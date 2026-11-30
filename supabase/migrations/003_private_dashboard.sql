-- =========================================================================
-- Migration 003: make pipeline data private
--
-- Before: the dashboard read with the anon key, which is public by design
-- (it ships in config.js), so anyone holding it could read jobs, programmes,
-- scholarships and the two dashboard views through the Supabase API.
--
-- After: the anon role can read nothing. The dashboard signs in with a
-- Supabase Auth user, and only users listed in dashboard_owners can read.
-- The bot (service-role key) and n8n (direct Postgres connection as the
-- table owner) are unaffected.
--
-- Run once in the Supabase SQL Editor, after 002_bugfixes.sql.
-- Requires Postgres 15+ (security_invoker views); Supabase projects are 15+.
--
-- Then, in the Supabase dashboard:
--   1. Authentication > Sign In / Providers: turn OFF "Allow new users to sign up".
--   2. Authentication > Users > Add user: create your login (tick auto-confirm).
--   3. Copy that user's UID and run:
--        INSERT INTO dashboard_owners (user_id) VALUES ('<your-user-uid>');
-- =========================================================================

-- -------------------------------------------------------------------------
-- 1. Owner allow-list
-- -------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dashboard_owners (
    user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

ALTER TABLE dashboard_owners ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON dashboard_owners FROM anon, authenticated;

-- SECURITY DEFINER so policies can consult the allow-list without granting
-- anyone read access to it. Empty search_path avoids search-path hijacking.
CREATE OR REPLACE FUNCTION public.is_owner()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.dashboard_owners WHERE user_id = (SELECT auth.uid())
    );
$$;

REVOKE EXECUTE ON FUNCTION public.is_owner() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_owner() TO authenticated;

-- -------------------------------------------------------------------------
-- 2. Remove all anonymous access
-- -------------------------------------------------------------------------
DROP POLICY IF EXISTS "Public read jobs" ON jobs;
DROP POLICY IF EXISTS "Public read programmes" ON programmes;
DROP POLICY IF EXISTS "Public read scholarships" ON scholarships;

REVOKE ALL ON
    jobs, job_applications, contacts, email_outreach, programmes, scholarships,
    scholarship_applications, tasks, metrics, user_profile
FROM anon;
REVOKE ALL ON dashboard_applications, dashboard_outreach FROM anon;

-- -------------------------------------------------------------------------
-- 3. Owner-only read access for the dashboard
-- -------------------------------------------------------------------------
-- The views now run with the caller's permissions (instead of the view
-- owner's, which bypassed RLS), so the owner policies below apply to them.
ALTER VIEW dashboard_applications SET (security_invoker = true);
ALTER VIEW dashboard_outreach SET (security_invoker = true);

REVOKE ALL ON
    jobs, job_applications, contacts, email_outreach, programmes, scholarships,
    scholarship_applications, tasks, metrics, user_profile
FROM authenticated;
GRANT SELECT ON jobs, job_applications, contacts, email_outreach, programmes, scholarships
    TO authenticated;
GRANT SELECT ON dashboard_applications, dashboard_outreach TO authenticated;

DROP POLICY IF EXISTS "Owner read jobs" ON jobs;
CREATE POLICY "Owner read jobs" ON jobs
    FOR SELECT TO authenticated USING ((SELECT public.is_owner()));

DROP POLICY IF EXISTS "Owner read job_applications" ON job_applications;
CREATE POLICY "Owner read job_applications" ON job_applications
    FOR SELECT TO authenticated USING ((SELECT public.is_owner()));

DROP POLICY IF EXISTS "Owner read contacts" ON contacts;
CREATE POLICY "Owner read contacts" ON contacts
    FOR SELECT TO authenticated USING ((SELECT public.is_owner()));

DROP POLICY IF EXISTS "Owner read email_outreach" ON email_outreach;
CREATE POLICY "Owner read email_outreach" ON email_outreach
    FOR SELECT TO authenticated USING ((SELECT public.is_owner()));

DROP POLICY IF EXISTS "Owner read programmes" ON programmes;
CREATE POLICY "Owner read programmes" ON programmes
    FOR SELECT TO authenticated USING ((SELECT public.is_owner()));

DROP POLICY IF EXISTS "Owner read scholarships" ON scholarships;
CREATE POLICY "Owner read scholarships" ON scholarships
    FOR SELECT TO authenticated USING ((SELECT public.is_owner()));
