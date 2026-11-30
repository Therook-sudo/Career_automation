-- =========================================================================
-- Migration 002: bug fixes
-- Run once in the Supabase SQL Editor (after 001_hardening.sql).
-- Safe to re-run: every statement is idempotent.
-- =========================================================================

-- -------------------------------------------------------------------------
-- 1. New columns
-- -------------------------------------------------------------------------
-- Outreach send retries: a Resend API error is retried with backoff instead
-- of being recorded as a bounce. After OUTREACH_MAX_ATTEMPTS the row becomes
-- status 'failed'.
ALTER TABLE email_outreach ADD COLUMN IF NOT EXISTS send_attempts INTEGER DEFAULT 0;
ALTER TABLE email_outreach ADD COLUMN IF NOT EXISTS last_error TEXT;

-- Real application deadline per programme, set with /deadline.
ALTER TABLE programmes ADD COLUMN IF NOT EXISTS application_deadline TIMESTAMP WITH TIME ZONE;

-- -------------------------------------------------------------------------
-- 2. Clean up data written by the old behaviour
-- -------------------------------------------------------------------------
-- Placeholder 3/5 scores cached after a failed Gemini call. Clearing them
-- makes the next /jobs call score these jobs for real.
UPDATE jobs
SET match_score = NULL,
    matched_skills = '{}',
    skill_gaps = '{}',
    red_flags = '{}',
    fit_summary = NULL,
    evaluated_at = NULL
WHERE fit_summary = 'DevOps & Cloud alignment (fallback score).';

-- /apply used to stamp date_applied when it only tailored the CV. An
-- application still in 'planning' has not been submitted.
UPDATE job_applications
SET date_applied = NULL
WHERE status = 'planning';

-- Seeded scholarships got deadline = insert time + 4 months, which was never a
-- real date. Clear deadlines that still match that pattern (within a day), so
-- they show as "Not set" until a real one is entered with /deadline.
UPDATE scholarships
SET deadline = NULL
WHERE deadline IS NOT NULL
  AND created_at IS NOT NULL
  AND abs(extract(epoch FROM (deadline - (created_at + INTERVAL '4 months')))) < 86400;
