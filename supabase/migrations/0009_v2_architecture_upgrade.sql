-- SkillMirror v2 Architecture Upgrade Migration
-- Adds async lifecycle metadata, Hiring-Safe / Blind-Review / Webhook fields on openings,
-- anti-cheat integrity telemetry + vision deductions on sessions, audio chunk tracking,
-- webhook delivery logs, and org API keys with strict Row-Level Security.

ALTER TYPE "public"."session_status" ADD VALUE IF NOT EXISTS 'pending';--> statement-breakpoint

ALTER TABLE "public"."interview_sessions"
  ADD COLUMN IF NOT EXISTS "processing_error" text,
  ADD COLUMN IF NOT EXISTS "processing_started_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "completed_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "integrity_telemetry" jsonb,
  ADD COLUMN IF NOT EXISTS "integrity_flags" jsonb,
  ADD COLUMN IF NOT EXISTS "vision_deductions" jsonb NOT NULL DEFAULT '[]'::jsonb;--> statement-breakpoint

GRANT SELECT ("processing_error", "processing_started_at", "completed_at")
  ON "public"."interview_sessions" TO authenticated;--> statement-breakpoint

ALTER TABLE "public"."openings"
  ADD COLUMN IF NOT EXISTS "hiring_safe_mode" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "blind_review_enabled" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "webhook_url" text,
  ADD COLUMN IF NOT EXISTS "webhook_secret" text;--> statement-breakpoint

ALTER TABLE "public"."candidate_reviews"
  ADD COLUMN IF NOT EXISTS "blind_revealed_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "blind_revealed_by" uuid REFERENCES "public"."profiles"("id") ON DELETE SET NULL;--> statement-breakpoint

ALTER TABLE "public"."reports"
  ADD COLUMN IF NOT EXISTS "cohort_percentile" real;--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "public"."audio_chunks" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "session_id" uuid NOT NULL REFERENCES "public"."interview_sessions"("id") ON DELETE CASCADE,
  "chunk_index" integer NOT NULL,
  "storage_path" text NOT NULL,
  "start_ms" integer NOT NULL DEFAULT 0,
  "end_ms" integer NOT NULL DEFAULT 0,
  "duration_ms" integer NOT NULL DEFAULT 0,
  "bytes" integer NOT NULL DEFAULT 0,
  "turn_idx" integer,
  "status" text NOT NULL DEFAULT 'uploaded',
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "audio_chunks_status_check" CHECK ("status" IN ('uploaded', 'failed', 'assembled')),
  CONSTRAINT "audio_chunks_index_nonneg" CHECK ("chunk_index" >= 0),
  CONSTRAINT "audio_chunks_bytes_nonneg" CHECK ("bytes" >= 0)
);--> statement-breakpoint

CREATE UNIQUE INDEX IF NOT EXISTS "audio_chunks_session_chunk_idx"
  ON "public"."audio_chunks" USING btree ("session_id", "chunk_index");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "audio_chunks_session_idx"
  ON "public"."audio_chunks" USING btree ("session_id");--> statement-breakpoint

ALTER TABLE "public"."audio_chunks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE "public"."audio_chunks" FROM PUBLIC, anon, authenticated;--> statement-breakpoint
GRANT SELECT ON TABLE "public"."audio_chunks" TO authenticated;--> statement-breakpoint
CREATE POLICY "audio_chunks_read" ON "public"."audio_chunks"
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.interview_sessions s
      WHERE s.id = session_id AND (s.user_id = auth.uid() OR public.is_org_member(s.org_id))
    )
  );--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "public"."webhook_deliveries" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "org_id" uuid NOT NULL REFERENCES "public"."organizations"("id") ON DELETE CASCADE,
  "opening_id" uuid REFERENCES "public"."openings"("id") ON DELETE SET NULL,
  "session_id" uuid REFERENCES "public"."interview_sessions"("id") ON DELETE SET NULL,
  "event_type" text NOT NULL,
  "target_url" text NOT NULL,
  "payload" jsonb NOT NULL,
  "status" text NOT NULL DEFAULT 'pending',
  "attempts" integer NOT NULL DEFAULT 0,
  "last_status_code" integer,
  "last_error" text,
  "next_retry_at" timestamp with time zone,
  "delivered_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "webhook_deliveries_event_type_check" CHECK ("event_type" IN ('interview.completed', 'scorecard.ready')),
  CONSTRAINT "webhook_deliveries_status_check" CHECK ("status" IN ('pending', 'delivered', 'failed'))
);--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "webhook_deliveries_org_created_idx"
  ON "public"."webhook_deliveries" USING btree ("org_id", "created_at" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "webhook_deliveries_opening_idx"
  ON "public"."webhook_deliveries" USING btree ("opening_id");--> statement-breakpoint

ALTER TABLE "public"."webhook_deliveries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE "public"."webhook_deliveries" FROM PUBLIC, anon, authenticated;--> statement-breakpoint
GRANT SELECT ON TABLE "public"."webhook_deliveries" TO authenticated;--> statement-breakpoint
CREATE POLICY "webhook_deliveries_org_read" ON "public"."webhook_deliveries"
  FOR SELECT TO authenticated
  USING (public.is_org_member(org_id));--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "public"."org_api_keys" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "org_id" uuid NOT NULL REFERENCES "public"."organizations"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "key_prefix" text NOT NULL,
  "key_hash" text NOT NULL UNIQUE,
  "created_by" uuid REFERENCES "public"."profiles"("id") ON DELETE SET NULL,
  "last_used_at" timestamp with time zone,
  "revoked_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "org_api_keys_org_idx"
  ON "public"."org_api_keys" USING btree ("org_id");--> statement-breakpoint

ALTER TABLE "public"."org_api_keys" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE "public"."org_api_keys" FROM PUBLIC, anon, authenticated;--> statement-breakpoint
GRANT SELECT ("id", "org_id", "name", "key_prefix", "created_by", "last_used_at", "revoked_at", "created_at")
  ON TABLE "public"."org_api_keys" TO authenticated;--> statement-breakpoint
CREATE POLICY "org_api_keys_org_read" ON "public"."org_api_keys"
  FOR SELECT TO authenticated
  USING (public.is_org_member(org_id));--> statement-breakpoint

-- Enable Supabase Realtime for interview_sessions when running on Supabase (no-op in local PGlite).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'interview_sessions'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.interview_sessions;
    END IF;
  END IF;
END $$;
