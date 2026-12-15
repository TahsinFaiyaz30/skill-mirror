-- Scalability composite indexes for high-volume (1,000+ openings / sessions / invitations) workloads.
-- Idempotent and safe to run against both Supabase PostgreSQL and local PGlite.

CREATE INDEX IF NOT EXISTS openings_org_updated_idx
  ON openings (org_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS interview_sessions_opening_kind_status_idx
  ON interview_sessions (opening_id, kind, status);

CREATE INDEX IF NOT EXISTS interview_sessions_org_created_idx
  ON interview_sessions (org_id, created_at DESC);

CREATE INDEX IF NOT EXISTS interview_sessions_status_active_idx
  ON interview_sessions (status, last_active_at);

CREATE INDEX IF NOT EXISTS invitations_org_created_idx
  ON invitations (org_id, created_at DESC);

CREATE INDEX IF NOT EXISTS invitations_candidate_created_idx
  ON invitations (candidate_user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS candidate_reviews_org_idx
  ON candidate_reviews (org_id);

CREATE INDEX IF NOT EXISTS reports_status_completed_idx
  ON reports (status, completed_at DESC);
