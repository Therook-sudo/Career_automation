-- =========================================================================
-- Migration 001: harden existing Path Pilot installations
-- Run this once in the Supabase SQL Editor if your database was created from
-- an older copy of supabase/schema.sql.
-- =========================================================================

-- -------------------------------------------------------------------------
-- 1. New job scoring / liveness columns
-- -------------------------------------------------------------------------
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS match_score INTEGER;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS matched_skills TEXT[] DEFAULT '{}';
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS skill_gaps TEXT[] DEFAULT '{}';
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS red_flags TEXT[] DEFAULT '{}';
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS fit_summary TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS evaluated_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS last_checked_at TIMESTAMP WITH TIME ZONE;

ALTER TABLE email_outreach ADD COLUMN IF NOT EXISTS provider_message_id VARCHAR(255);

ALTER TABLE metrics ADD COLUMN IF NOT EXISTS offers_count INTEGER DEFAULT 0;
ALTER TABLE metrics ADD COLUMN IF NOT EXISTS dm_reply_rate NUMERIC(5,2) DEFAULT 0.00;
ALTER TABLE metrics ADD COLUMN IF NOT EXISTS acceptance_rate NUMERIC(5,2) DEFAULT 0.00;

-- -------------------------------------------------------------------------
-- 2. Remove duplicate application rows, then enforce one per entity
-- -------------------------------------------------------------------------
DELETE FROM job_applications a
USING job_applications b
WHERE a.job_id IS NOT NULL
  AND a.job_id = b.job_id
  AND (a.created_at, a.id) > (b.created_at, b.id);

DELETE FROM scholarship_applications a
USING scholarship_applications b
WHERE a.programme_id IS NOT NULL
  AND a.programme_id = b.programme_id
  AND (a.created_at, a.id) > (b.created_at, b.id);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'job_applications_job_id_key'
    ) THEN
        ALTER TABLE job_applications ADD CONSTRAINT job_applications_job_id_key UNIQUE (job_id);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'scholarship_applications_programme_id_key'
    ) THEN
        ALTER TABLE scholarship_applications
            ADD CONSTRAINT scholarship_applications_programme_id_key UNIQUE (programme_id);
    END IF;
END $$;

-- -------------------------------------------------------------------------
-- 3. Indexes
-- -------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_jobs_last_checked ON jobs(last_checked_at ASC NULLS FIRST);
CREATE INDEX IF NOT EXISTS idx_jobs_match_score ON jobs(match_score DESC);
CREATE INDEX IF NOT EXISTS idx_job_apps_last_update ON job_applications(last_update DESC);
CREATE INDEX IF NOT EXISTS idx_email_outreach_provider_id ON email_outreach(provider_message_id);

-- -------------------------------------------------------------------------
-- 4. Row Level Security
-- -------------------------------------------------------------------------
ALTER TABLE jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE job_applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_outreach ENABLE ROW LEVEL SECURITY;
ALTER TABLE programmes ENABLE ROW LEVEL SECURITY;
ALTER TABLE scholarships ENABLE ROW LEVEL SECURITY;
ALTER TABLE scholarship_applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE metrics ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_profile ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public read jobs" ON jobs;
CREATE POLICY "Public read jobs" ON jobs
    FOR SELECT TO anon, authenticated USING (true);

DROP POLICY IF EXISTS "Public read programmes" ON programmes;
CREATE POLICY "Public read programmes" ON programmes
    FOR SELECT TO anon, authenticated USING (true);

DROP POLICY IF EXISTS "Public read scholarships" ON scholarships;
CREATE POLICY "Public read scholarships" ON scholarships
    FOR SELECT TO anon, authenticated USING (true);

REVOKE ALL ON user_profile, job_applications, scholarship_applications, contacts, email_outreach, tasks, metrics
    FROM anon, authenticated;
GRANT SELECT ON jobs, programmes, scholarships TO anon, authenticated;

CREATE OR REPLACE VIEW dashboard_applications AS
SELECT
    id,
    job_id,
    status,
    date_applied,
    last_update,
    created_at
FROM job_applications;

CREATE OR REPLACE VIEW dashboard_outreach AS
SELECT
    eo.id,
    eo.job_id,
    j.company,
    j.title AS job_title,
    c.name AS recruiter_name,
    eo.channel,
    eo.subject,
    eo.status,
    eo.send_at,
    eo.sent_at,
    eo.follow_up_sequence_id
FROM email_outreach eo
LEFT JOIN contacts c ON c.id = eo.contact_id
LEFT JOIN jobs j ON j.id = eo.job_id;

GRANT SELECT ON dashboard_applications, dashboard_outreach TO anon, authenticated;
