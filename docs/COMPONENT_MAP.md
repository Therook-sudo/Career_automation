# 🗺️ Path Pilot — System Component Map & Architecture Specification

## 1. Executive Summary
This document defines the formal component ownership contracts, runtime topologies, data models, integration interfaces, and failure mode specifications for **Path Pilot** (Autonomous Career Pipeline & MSc Scholarship Tracker).

---

## 2. Component Ownership Contracts & Failure Mode Matrix

### 2.1 Persistence & Data Storage Layer (`supabase/schema.sql`)

#### A. Relational Database & State Store
* **Owns**:
  * 10 relational tables: `jobs`, `job_applications`, `contacts`, `email_outreach`, `programmes`, `scholarships`, `scholarship_applications`, `tasks`, `metrics`, and `user_profile`.
  * Primary key generation via `uuid_generate_v4()`, foreign-key constraints with `ON DELETE CASCADE` / `SET NULL`.
  * Uniqueness guarantees: `jobs.job_url`, `programmes.main_link`, `job_applications.job_id`, `scholarship_applications.programme_id`.
  * Performance indexes: `idx_jobs_status`, `idx_jobs_posted_date`, `idx_jobs_last_checked`, `idx_jobs_match_score`, `idx_job_apps_status`, `idx_job_apps_last_update`, `idx_scholarships_deadline`, `idx_tasks_due_date`, `idx_email_outreach_status`, and `idx_email_outreach_provider_id`.
  * PL/pgSQL trigger function `update_updated_at_column()` on `jobs`.
  * Row Level Security on every table plus the sanitized `dashboard_applications` and `dashboard_outreach` views.
* **Talks to**:
  * Hosted Supabase PostgreSQL engine.
  * Node.js microservices via `@supabase/supabase-js` HTTPS REST client (service-role key).
  * The browser dashboard via the anon key and RLS policies.
  * n8n automation engine via PostgreSQL protocol connection.
* **Does NOT own**:
  * Application-level data filtering, AI prompt generation, or scraping execution.
* **Failure Modes & Degradation**:
  * *Database Unreachable / Invalid Credentials*: Supabase client returns an `error` object on query calls. Service functions log the error and return safe fallbacks (empty arrays or default objects); Telegram bot outputs descriptive user-facing warnings (e.g. `"⚠️ Failed to query jobs table"`).
  * *Older Database Without the Migration*: `supabase/migrations/001_hardening.sql` adds the scoring columns, unique constraints, RLS policies, and dashboard views. Until it runs, dashboard view queries fail and the UI banner names the missing relation.

---

### 2.2 Ingestion & Sourcing Layer

#### A. Job Sourcing Engine (`src/services/jobFetcher.ts`)
* **Owns**:
  * Ingestion logic for RemoteOK API, WeWorkRemotely RSS, and 14 Google Alerts RSS feeds (`config/google_alerts.txt`).
  * Keyword relevance filtering (`TITLE_KEYWORDS`) and tag extraction (`TECH_STACK_TAGS`).
  * Deduplicating and writing records into the `jobs` table (`UPSERT` with `onConflict: 'job_url'`).
* **Talks to**:
  * RemoteOK API (`https://remoteok.com/api`).
  * WeWorkRemotely RSS feed (`https://weworkremotely.com/categories/remote-devops-sysadmin-jobs.rss`).
  * Google Alerts RSS feeds listed in `config/google_alerts.txt` (or `GOOGLE_ALERTS_RSS_URLS` env).
  * Supabase Client (`supabase.from('jobs')`).
* **Does NOT own**:
  * Match scoring or skill gap analysis (owned by `jobEvaluator.ts`).
  * Job application creation (owned by `aiTailor.ts`).
  * Background interval invocation (invoked at startup, on a 6-hour `setInterval` in `src/bot/index.ts`, or via `/fetch_jobs`).
* **Failure Modes & Degradation**:
  * *Feed Unreachable / Network Timeout*: Wrapped in `Promise.allSettled`; failed feeds log warnings to console while healthy feeds proceed without crashing the process.
  * *Database Write Failure*: Errors logged per URL; unwritten jobs are retried on the next sweep. The `/fetch_jobs` command reports actual counts of fetched vs upserted records.

#### B. Scholarship & Programme Sourcing Engine (`src/services/scholarshipFetcher.ts`)
* **Owns**:
  * Sourcing and seeding European and international MSc programmes (`SEED_PROGRAMMES`) and linked fully-funded scholarships.
  * Writing programme metadata into `programmes` (`UPSERT` on `main_link`).
  * Refreshing scholarship metadata for existing rows. Deadlines are never written by the seed: new scholarship rows start with `deadline = NULL`, and the real date is set with `/deadline <school_id> YYYY-MM-DD` (stored on `programmes.application_deadline` and copied to the linked scholarship).
* **Talks to**:
  * Supabase Client (`supabase.from('programmes')`, `supabase.from('scholarships')`).
* **Does NOT own**:
  * Checklist generation (owned by `checklistGenerator.ts`) or SOP drafting (owned by `sopGenerator.ts`).
* **Trigger Points**:
  * 5 seconds after startup.
  * Every 24 hours via `setInterval` (metadata refresh only; deadlines are never touched).
  * On demand via `/fetch_schools`.
* **Failure Modes & Degradation**:
  * *Database Upsert Failure*: The loop logs the failing record, skips incrementing `progInserted`/`scholInserted`, and continues with the remaining seeds; the function returns `{ programmesCount, scholarshipsCount }` and logs a summary. Startup/scheduled rejections are caught by `.catch()` in `src/bot/index.ts` and logged as `Initial school fetch error` / `Scheduled school fetch error`. `/fetch_schools` returns a user-facing completion or failure message.

#### C. Job Liveness & Dead Board Prober (`src/services/livenessChecker.ts`)
* **Owns**:
  * Performing HTTP `GET` requests against open listings in rotating batches (default 100 per run, 5 concurrent via `LIVENESS_MAX_JOBS` / `LIVENESS_CONCURRENCY`).
  * Ordering by `last_checked_at ASC NULLS FIRST` and stamping every probed row, so the same leading batch is not re-checked while other postings wait.
  * Checking response status and body markers (`404`, `410`, `'job is no longer available'`, `'position has been filled'`, `'this job has expired'`) to detect dead listings.
  * Updating dead listings to `status = 'closed'` in the `jobs` table.
* **Talks to**:
  * Target job URLs via Axios (**6000ms timeout**, browser User-Agent, `validateStatus: (status) => status < 500`).
  * Supabase Client (`supabase.from('jobs')`).
* **Does NOT own**:
  * Deleting job records (only updates `status = 'closed'` to preserve historical tracking).
  * Continuous crawling (invoked once at startup with 5s delay, every 24 hours via `setInterval` in `src/bot/index.ts`, or on demand via `/check_liveness`).
* **Failure Modes & Degradation**:
  * *Network Timeout / Connection Refused / 5xx Server Errors*: Non-404 network failures and timeouts are caught and ignored without marking the job closed, preserving the `open` status to avoid false-positive closures on temporary network blips. `last_checked_at` is still stamped so the row rotates to the back of the queue.

---

### 2.3 AI Orchestration Engine (`gemini-2.5-flash`)

All AI services share `src/lib/gemini.ts`, which reads `GEMINI_MODEL` (default `gemini-2.5-flash`), retries once, requests `application/json` for structured outputs, and centralizes JSON parsing.

#### A. Job Fit Evaluator (`src/services/jobEvaluator.ts`)
* **Owns**:
  * Computing 1–5 Star match scores, matched skills, skill gaps, red flags, and fit summaries between `user_profile` candidate skills and target `jobs` listing.
  * Persisting the result to `jobs.match_score`, `matched_skills`, `skill_gaps`, `red_flags`, `fit_summary`, and `evaluated_at`.
* **Talks to**:
  * Google Gemini API (`gemini-2.5-flash`), Supabase Client (`user_profile`, `jobs`).
* **Does NOT own**:
  * Updating baseline candidate resume text (owned by `user_profile`).
* **Failure Modes & Degradation**:
  * *Cached Score*: If `match_score` and `evaluated_at` are present and under seven days old, the persisted evaluation is returned without an API call unless `force = true`.
  * *Missing `GEMINI_API_KEY` (`!genAI`)*: Evaluates candidate skills against `job.tech_stack_tags`, computing rule-based score `score = Math.min(5, Math.max(1, Math.round((matched.length / (requiredTags.length || 1)) * 5)))`, returning the matched/gap arrays and a fallback summary; the result is persisted.
  * *Gemini Runtime Error / JSON Parse Error*: Catches error, logs `console.error('⚠️ Job evaluation error:', err.message)`, returns a neutral 3-star placeholder with a red flag noting the failure. The placeholder is **not** persisted, so the next call retries the AI instead of serving a fake cached score for seven days.

#### B. Resume Tailoring Engine (`src/services/aiTailor.ts`)
* **Owns**:
  * Generating tailored 3-sentence summary, aligned keywords, and customized bullet points for target `job_id`.
  * Inserting/updating `job_applications` record with initial status `planning` and `application_channel: 'portal'`. `date_applied` is left empty: it is set by `/status <job_id> applied` (or any later status) the first time the application leaves `planning`.
* **Talks to**:
  * Google Gemini API (`gemini-2.5-flash`), Supabase Client (`user_profile`, `jobs`, `job_applications`).
* **Does NOT own**:
  * Physical PDF/DOCX rendering or export.
* **Failure Modes & Degradation**:
  * *No stored CV / missing `GEMINI_API_KEY`*: Throws (`requireResumeText` / `requireAi`) instead of generating mock bullets, because a template would invent experience. `/apply` reports the reason.
  * *Gemini API Runtime / Parse Failure*: Logs `console.error('⚠️ Gemini AI Tailoring error:', error.message)` and throws error; `/apply` bot command catches and alerts user: `"⚠️ Error tailoring resume: <error_message>"`.

#### C. STAR Interview Prep Generator (`src/services/interviewPrep.ts`)
* **Owns**:
  * Synthesizing structured Situation-Task-Action-Result stories and 3 high-probability technical interview questions for target role.
* **Talks to**:
  * Google Gemini API (`gemini-2.5-flash`), Supabase Client (`jobs`, `user_profile`).
* **Does NOT own**:
  * Application tracking or state mutation.
* **Failure Modes & Degradation**:
  * *No stored CV / missing `GEMINI_API_KEY`*: Throws instead of returning hardcoded stories; the prompt also forbids inventing employers, projects, tools, or numbers.
  * *Gemini API Runtime / Parse Failure*: Logs `console.error('⚠️ Interview prep generation error:', err.message)` and throws error; `/prep` bot command catches and alerts user: `"⚠️ Error generating interview prep: <error_message>"`.

#### D. Application Form Answer Assistant (`src/services/applicationAnswers.ts`)
* **Owns**:
  * Generating grounded 60–120 word portal form answers matching candidate cloud experience to custom questions.
* **Talks to**:
  * Google Gemini API (`gemini-2.5-flash`), Supabase Client (`jobs`, `user_profile`).
* **Does NOT own**:
  * Automated form submission into third-party applicant portals.
* **Failure Modes & Degradation**:
  * *No stored CV / missing `GEMINI_API_KEY`*: Throws; `/answer` reports the error. There is no canned answer, because it would claim experience the candidate may not have.
  * *Gemini API Runtime / Generation Failure*: The error propagates to `/answer`, which reports it. (Previously this returned a canned string: `"I am enthusiastic about the ${role} role at ${company}. My technical background in Cloud Architecture, Kubernetes, and automated CI/CD enables me to add immediate value to your infrastructure team."` without throwing or crashing the bot.

#### E. Document Checklist Generator (`src/services/checklistGenerator.ts`)
* **Owns**:
  * Extracting required admission items from programme notes, calculating due dates backwards from `programmes.application_deadline`, then the linked scholarship deadline, then a flagged `now + 3 months` estimate (due dates are never placed in the past), and inserting structured tasks into `tasks` table with `status: 'pending'`.
  * Idempotency: if the programme's application already has `pending`/`in_progress` tasks, they are returned (`created: false`) instead of inserting a duplicate set.
  * Creating/getting `scholarship_applications` record with initial status `planning` (one per programme, enforced by a unique constraint).
* **Talks to**:
  * Google Gemini API (`gemini-2.5-flash`), Supabase Client (`programmes`, `scholarship_applications`, `tasks`, `user_profile`).
* **Does NOT own**:
  * Proactive background push reminders (tasks are stored in the database and queried on-demand via `/tasks`).
* **Failure Modes & Degradation**:
  * *Missing `GEMINI_API_KEY` (`!genAI`)*: Generates a fixed 6-task checklist (SOP draft [45d, urgent], Academic Recommendation Letters [40d, high], Official Transcripts & Apostille [35d, high], IELTS/TOEFL English test [30d, medium], Europass CV format [20d, medium], Online portal submission [7d, urgent]).
  * *Gemini API Runtime / JSON Parse Failure*: Catches error, logs `console.error('⚠️ Gemini Checklist extraction error:', err.message)`, and falls back to a 2-task array (Draft SOP [30d, urgent], Recommendation letters [25d, high]), persisting tasks to `tasks` table.

#### F. Statement of Purpose (SOP) Generator (`src/services/sopGenerator.ts`)
* **Owns**:
  * Drafting 500–700 word academic SOPs connecting DevOps experience to university curriculum.
  * Saving drafted SOP in `scholarship_applications.sop_draft` (with `status: 'planning'`).
* **Talks to**:
  * Google Gemini API (`gemini-2.5-flash`), Supabase Client (`programmes`, `user_profile`, `scholarship_applications`).
* **Does NOT own**:
  * University application submission.
* **Failure Modes & Degradation**:
  * *No stored CV / missing `GEMINI_API_KEY`*: Throws instead of writing a template SOP. The prompt forbids inventing grades, honours, theses, employers, or metrics.
  * *Gemini API Runtime Error*: Logs `console.error('⚠️ Gemini SOP Generator error:', err.message)` and throws error; `/sop` bot command catches and alerts user: `"⚠️ Error generating SOP: <error_message>"`.

#### G. Weekly Metrics & Velocity Engine (`src/services/metricsEngine.ts`)
* **Owns**:
  * Aggregating 7-day funnel metrics: sourced jobs count (`gte('created_at', weekStart)`), applications count, response count (`status IN ('interview','offer','rejected')`), active interviews, offers this week, outreach sent/replied counts, DM reply rate, and offer rate.
  * Counting applications submitted this week by `date_applied` (not row creation: `/apply` alone creates a `planning` row).
  * Calculating ghosting rate as the share of applications submitted (`date_applied`) more than 14 days ago that are still `applied` or `no_response`.
  * Calculating **real average response latency** from `job_applications.date_applied` to `last_update` (set by `/status`) for responded applications (0 / "no responses yet" when none exist).
  * Calling Gemini AI to produce strategic synthesis and insights summary.
  * Persisting weekly rollups into `metrics` table (`UNIQUE(category, week_start)`).
* **Talks to**:
  * Google Gemini API (`gemini-2.5-flash`), Supabase Client (`jobs`, `job_applications`, `email_outreach`, `metrics`).
* **Does NOT own**:
  * Daily scheduled task reminders.
* **Failure Modes & Degradation**:
  * *Missing `GEMINI_API_KEY` (`!genAI`)*: Formats deterministic metrics template string with counts, reply rate, real latency (or "no responses yet"), and ghosting rate; upserts record to `metrics`.
  * *Gemini Synthesis Failure*: Catches error, logs `console.error('⚠️ Gemini Metrics digest error:', err.message)`, sets summary to concise numerical activity string, and completes upsert into `metrics` table.
  * *No Response Data*: `avgResponseDays = 0` and the bot renders "no responses yet" rather than a fabricated baseline.

---

### 2.4 Outreach & Lead Discovery Layer

#### A. Recruiter Lead Discovery (`src/services/leadFinder.ts`)
* **Owns**:
  * Proposing hiring manager / technical recruiter contact profiles based on target company.
  * Without an email: reusing a contact at the same company that already has an email, or returning an unsaved proposal (`source: 'Proposed (unverified)'`). Placeholder company names (`Google Alerts Lead`, `Unknown`, `Target Company`) are never used for matching, since unrelated jobs share them.
  * With a supplied email: identifying the contact by that email (case-insensitive) or inserting a new one with `confidence_score: 1.0`, `source: 'Manual verification'`. An existing contact's email is never overwritten.
* **Talks to**:
  * Supabase Client (`contacts`).
* **Does NOT own**:
  * Email sequence scheduling or dispatch.
  * Email-address discovery/guessing. It never fabricates `recruiting@<company>.com` because bounces damage sender reputation.
* **Failure Modes & Degradation**:
  * *Database Error*: Throws `Error('Failed to create contact for company <company>')`, caught and reported by `/outreach` command handler.
  * *No Verified Email*: `/outreach` reports the proposed contact and asks for a verified address; nothing is scheduled.

#### B. Outreach Email Service (`src/services/emailOutreach.ts`)
* **Owns**:
  * `draftPersonalizedEmail`: Generates cold email draft via Gemini AI (grounded in the stored CV) or 4-stage plain fallback templates that make no claims beyond the stored headline (Stage 1: initial outreach, Stage 2: short reminder, Stage 3: check-in / value-add, Stage 4: breakup email).
  * `scheduleOutreachEmail`: Inserts an outreach record into `email_outreach` with `status: 'scheduled'`, `channel: 'email'`, and `follow_up_sequence_id: sequenceStage` (invoked by `/outreach` command and by follow-up scheduling).
  * `sendOutreachEmail`: Dispatches via Resend API using `OUTREACH_SENDER_EMAIL` (default `'onboarding@resend.dev'`), stores `provider_message_id`, and transitions status to `'sent'`. On an API error it keeps the row `scheduled`, pushes `send_at` back with exponential backoff, and records `send_attempts` / `last_error`; after `OUTREACH_MAX_ATTEMPTS` (default 5) the row becomes `'failed'`.
  * `processScheduledOutreach`: Background dispatcher that selects due `scheduled` emails (`send_at <= now`), enforces `OUTREACH_DAILY_CAP` (default 15, counted by `sent_at` today regardless of later status), never overlaps a previous run, sends up to `OUTREACH_BATCH_SIZE` (default 10), and queues the next stage with delays 2/3/5 days after stages 1/2/3.
  * `cancelSequenceOnReply`: Updates pending records for a contact to `status: 'cancelled'` and marks sent outreach as `replied`.
  * `listPendingOutreach`: Read model for `/outreach_pending`.
* **Talks to**:
  * Google Gemini API (`gemini-2.5-flash`), Resend API, Supabase Client (`email_outreach`, `contacts`, `jobs`, `user_profile`).
* **Does NOT own**:
  * Inbound reply detection itself. `src/services/outreachWebhook.ts` exposes `POST /webhooks/outreach`, verifies `OUTREACH_WEBHOOK_SECRET`, and calls this service on reply/bounce events.
* **Failure Modes & Degradation**:
  * *Missing `RESEND_API_KEY`*: In development, simulates a send and transitions status to `'sent'`; in production (`NODE_ENV=production`), logs an error and leaves the record scheduled rather than pretending it was delivered.
  * *Invalid Recipient*: Marks the record `'bounced'` instead of sending to `test@example.com`.
  * *Resend API Error / `sendError`*: Not treated as a bounce (real bounces arrive via the webhook). Retried with backoff; marked `'failed'` after `OUTREACH_MAX_ATTEMPTS`.
  * *Daily Cap Reached*: Skips dispatch for the rest of the UTC day; due records remain `'scheduled'`.
  * *Duplicate Follow-Up*: `scheduleNextFollowUp` checks for an existing stage before inserting.

---

### 2.5 Runtime, Interfaces & Deployment Layer

#### A. Telegraf Telegram Bot Worker (`src/bot/index.ts`)
* **Owns**:
  * Private user authorization middleware (`TELEGRAM_ALLOWED_USER_ID`). The bot refuses to start if the variable is missing.
  * Startup sweeps (runs `runJobSourcingPipeline`, `runScholarshipSourcingPipeline`, `checkJobsLiveness`, and `processScheduledOutreach` after a 5-second initial delay).
  * Recurring schedulers: job sourcing every 6 hours, liveness checks every 24 hours, programme metadata refresh every 24 hours, and the outreach dispatcher every 5 minutes.
  * Starts the inbound outreach webhook server when `OUTREACH_WEBHOOK_SECRET` is set.
  * Command dispatch and text message listeners, with Markdown escaping for dynamic content.
* **Talks to**:
  * Telegram Bot API (Long Polling via `bot.launch()`), Internal services in `src/services/`, Supabase Client.
* **Does NOT own**:
  * Web dashboard rendering or n8n workflow execution.
* **Failure Modes & Degradation**:
  * *Missing Telegram Bot Token / Allowed User ID*: Exits at startup with a clear error instead of exposing an open bot.
  * *Telegram 409 Conflict*: Process terminates; Docker daemon automatically restarts container.
  * *Unhandled Handler Error*: `bot.catch` logs the error and sends a generic failure message.

#### B. Web Dashboard (`dashboard/index.html` on Nginx `:8080`)
* **Owns**:
  * Client-side visual Kanban board (`Planning`, `Applied`, `Interviewing`, `Offers/Closed`) and data tables for MSc programmes and outreach records.
  * Rendering application status from the `dashboard_applications` view (not `jobs.status`), AI match scores, skill gaps, and fit summaries.
  * Reading configuration from `window.__PIPELINE_CONFIG__` in `config.js`, generated at container start from `SUPABASE_URL` and `SUPABASE_ANON_KEY`.
  * HTML-escaping every dynamic value before inserting it into the DOM.
* **Talks to**:
  * Supabase REST API via `@supabase/supabase-js` browser client, using the anon key and RLS-protected tables/views.
* **Does NOT own**:
  * Backend AI dispatch or automated background syncing.
  * Access to CV text, contact emails, email bodies, tailored summaries, tasks, or metrics.
* **Failure Modes & Degradation**:
  * *Missing/Placeholder Configuration*: If `config.js` is absent or still contains `YOUR_...`, the dashboard shows a visible configuration banner instead of silently querying a placeholder host.
  * *Query Failure*: Supabase resolves failed requests with `{ data, error }`; the dashboard shows the error messages in the banner and renders whatever data succeeded.
  * *Missing Tables/Views*: If the hardening migration has not been run, `dashboard_applications` / `dashboard_outreach` queries fail and the banner identifies the missing relation.

#### C. n8n Automation Engine (`n8n/google_sheets_sync_workflow.json` on `:5678`)
* **Owns**:
  * 15-minute recurring cron schedule.
  * Executing 4 parallel database query branches and syncing rows to Google Sheets `Path pilot`:
    * Branch 1: `Jobs Pipeline` (matched on `Job URL`; exports real `match_score`, `matched_skills`, `skill_gaps`, `fit_summary`)
    * Branch 2: `Cold Outreach` (matched on `Email`)
    * Branch 3: `Schools & Scholarships` (matched on `Application Link`)
    * Branch 4: `Tasks` (matched on `Description`)
* **Talks to**:
  * Supabase PostgreSQL, Google Sheets API.
* **Does NOT own**:
  * Job scraping or AI prompt generation.
* **Failure Modes & Degradation**:
  * *Empty Tables*: Downstream append node is skipped when query returns 0 rows, preventing blank row writes.
  * *Missing Credentials*: The exported workflow intentionally contains no credentials; attach Postgres and Google Sheets credentials after import (setup note embedded in the workflow).

---

## 3. Deployment & Container Topology

The system is deployed on a Contabo Linux VPS using Docker Compose alongside existing workloads:

| Container Name | Base Image | Port Mapping | Bound Host Interface | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `pipeline_bot` | `node:22-alpine` | `3011:3001` | `127.0.0.1:3011` | Telegram Bot Worker, schedulers, and inbound outreach webhook |
| `pipeline_dashboard`| `nginx:alpine` (built from `dashboard/Dockerfile`) | `8080:80` | `127.0.0.1:8080` | Static Web Kanban Dashboard |
| `n8n_pipeline` | `docker.n8n.io/n8nio/n8n:latest` | `5678:5678` | `127.0.0.1:5678` | 4-Branch Google Sheets Sync Engine |

* Host Nginx terminates SSL via Certbot (Let's Encrypt) and proxies `pipeline.therook.xyz` to `127.0.0.1:8080` and `n8n.therook.xyz` to `127.0.0.1:5678`. The outreach webhook (`POST /webhooks/outreach`, `GET /health`) listens on `127.0.0.1:3011` on the host (container port `3001`) and is only reachable externally if you add a proxy rule.
* The bot container runs as the non-root `node` user, installs production dependencies with `npm ci --omit=dev`, and copies `config/` (mounted read-only in Compose) so `config/google_alerts.txt` can be edited without a rebuild.
* The dashboard container generates `config.js` at startup from `SUPABASE_URL` and `SUPABASE_ANON_KEY`; it fails fast if either is missing and never receives the service-role key.
* Environment variables (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_ALLOWED_USER_ID`, `GEMINI_API_KEY`, `RESEND_API_KEY`, `OUTREACH_WEBHOOK_SECRET`) are injected via `.env` deployed by GitHub Actions (`.github/workflows/deploy.yml`).
* CI (`.github/workflows/deploy.yml`) type-checks and builds the project, validates the n8n JSON, then deploys only on pushes to `main` (or manual dispatch).

---

## 4. Verbatim Telegram Command & Interface Registry

The Telegram bot (`src/bot/index.ts`) registers command handlers, message listeners, and advertised help menu actions as follows:

### 4.1 Registered Command Handlers & Listeners

| Command / Handler | Registration Type | Functional Purpose |
| :--- | :--- | :--- |
| `/start` | `bot.start` | Initializes user session and outputs welcome guidance. |
| `/help` | `bot.help` | Prints complete command reference manual across all pipelines. |
| `/fetch_jobs` | `bot.command('fetch_jobs')` | Executes immediate job sourcing sweep (RemoteOK, WWR, Google Alerts). |
| `/check_liveness`| `bot.command('check_liveness')` | Runs HTTP probe on open jobs, marking 404/expired postings as `closed`. |
| `/dashboard` | `bot.command('dashboard')` | Returns aggregated count metrics across jobs, applications, and tasks. |
| `/jobs` | `bot.command('jobs')` | Queries open jobs and dynamically computes 1–5⭐ Gemini match scores. Supports `refresh` and `rescore` suffixes. |
| `/jobs_remote` | `bot.command('jobs_remote')` | Same renderer as `/jobs`, filtered to `is_remote = true`. |
| `/apply <job_id>` | `bot.command('apply')` | Tailors CV summary & bullets for `job_id`, creating `job_applications` record with status `planning`. |
| `/prep <job_id>` | `bot.command('prep')` | Generates STAR-method interview stories & technical questions for `job_id`. |
| `/answer <job_id> <q>` | `bot.command('answer')` | Drafts grounded 60–120 word response for custom portal form question. |
| `/outreach <job_id> [email]` | `bot.command('outreach')` | Proposes/reuses a recruiter contact and queues the initial cold email. Requires a verified email; never fabricates one. |
| `/outreach_pending` | `bot.command('outreach_pending')` | Lists scheduled cold emails ordered by `send_at`. |
| `/schools` | `bot.command('schools')` | Queries and lists tracked European & UK MSc programmes. |
| `/scholarships` | `bot.command('scholarships')` | Queries and lists fully-funded scholarships ordered by deadline. |
| `/fetch_schools` | `bot.command('fetch_schools')` | Runs the programme/scholarship seed and metadata refresh on demand. |
| `/checklist <school_id>` | `bot.command('checklist')` | Generates AI document preparation checklist and saves items to `tasks`. |
| `/sop <school_id>` | `bot.command('sop')` | Generates tailored Statement of Purpose for `school_id` and saves to `scholarship_applications`. |
| `/tasks` | `bot.command('tasks')` | Queries and lists active checklist tasks from `tasks` table on demand. |
| `/report` | `bot.command('report')` | Computes 7-day velocity, real response latency, ghosting rates, offers, and AI synthesis. |
| `/sop_sample <text>` | `bot.command('sop_sample')` (alias `/sopsample`, `/sop sample`) | Stores user's writing style sample in `user_profile.parsed_json`. |
| `/resume` | `bot.command('resume')` | Displays the stored base CV profile. |
| `/resume update <text>` | `bot.command('resume')` | Replaces `user_profile.raw_resume_text`. |
| *Direct CV Text Paste*| `bot.on('text')` | Holds pasted CV-like text (>100 chars containing 'experience', 'skills', or 'education') for 30 minutes; it is saved to `user_profile.raw_resume_text` only after `/resume confirm`. |

### 4.2 Advertised `/help` Menu Actions & Resolution Mapping

Every command advertised in `/help` now has a registered handler:

| Advertised `/help` Command | Advertised Description | Code Implementation Resolution |
| :--- | :--- | :--- |
| `/jobs` | Show recent DevOps jobs with 1-5⭐ score & skill gaps | Handled by `bot.command('jobs')`. Suffixes `refresh` and `rescore` fetch or force re-score. |
| `/jobs refresh` | Fetch fresh RSS feeds, then show jobs | Handled by `bot.command('jobs')` (`shouldFetch`). |
| `/jobs rescore` | Re-run AI scoring for latest jobs | Handled by `bot.command('jobs')` (`shouldRescore`). |
| `/jobs_remote` | Show remote-only job listings | Handled by `bot.command('jobs_remote')`, filtered on `is_remote`. |
| `/fetch_jobs` | Run automated job scrapers now | Handled by `bot.command('fetch_jobs')`. |
| `/check_liveness` | Verify open job links & mark expired as closed | Handled by `bot.command('check_liveness')`. |
| `/apply <job_id>` | Tailor CV & create application record | Handled by `bot.command('apply')`. |
| `/prep <job_id>` | STAR Method interview prep stories | Handled by `bot.command('prep')`. |
| `/answer <job_id> <q>` | Answer portal form questions | Handled by `bot.command('answer')`. |
| `/outreach <job_id> [email]` | Discover recruiter & schedule email | Handled by `bot.command('outreach')`; requires a verified email before scheduling. |
| `/outreach_pending` | Show cold emails waiting to send | Handled by `bot.command('outreach_pending')` via `listPendingOutreach()`. |
| `/schools` | Show upcoming MSc programmes | Handled by `bot.command('schools')`. |
| `/scholarships` | Show fully-funded scholarships | Handled by `bot.command('scholarships')`. |
| `/fetch_schools` | Run school sourcing sweep | Handled by `bot.command('fetch_schools')`. |
| `/checklist <school_id>` | Generate AI task checklist | Handled by `bot.command('checklist')`. |
| `/sop <school_id>` | Generate Statement of Purpose (SOP) | Handled by `bot.command('sop')`. |
| `/sop_sample <text>` | Save your SOP writing style guide | Handled by `bot.command('sop_sample')` (also `/sopsample` and `/sop sample`). |
| `/dashboard` | Live 7-day pipeline summary | Handled by `bot.command('dashboard')`. |
| `/tasks` | Daily tasks & deadline checklist | Handled by `bot.command('tasks')`. |
| `/report` | Weekly AI synthesis & funnel velocity digest | Handled by `bot.command('report')`. |
| `/resume` | View your base CV profile | Handled by `bot.command('resume')`. |
| `/resume update <text>` | Replace your base CV profile | Handled by `bot.command('resume')`. |

---

## 5. Architectural Decisions & Trade-Offs (ADRs)

### ADR-001: Separation of API Client and Database Ingestion Protocols
* **Context**: Application microservices and n8n interact with Supabase with different connection lifecycle requirements.
* **Decision**: Node.js services utilize `@supabase/supabase-js` over HTTPS REST for stateless operations, while n8n uses PostgreSQL client connections for scheduled batch syncs.
* **Consequences**: Standardized API error handling in Node.js while supporting relational batch querying in n8n.

### ADR-002: Ingestion via Google Alerts RSS Feeds
* **Context**: Direct automated scraping on major career portals triggers Cloudflare bot challenges and IP blocks.
* **Decision**: Ingested curated Google Alerts RSS feeds (`config/google_alerts.txt`), leveraging Google's indexing infrastructure to receive clean XML streams.
* **Consequences**: Avoids headless browser overhead and paid proxy infrastructure.

### ADR-003: Grounded Prompting for AI Resume Tailoring
* **Context**: Generative models tend to fabricate past employment titles, metrics, or technologies when tailoring resumes.
* **Decision**: Constrained Gemini prompts to the candidate's canonical `user_profile` in PostgreSQL, instructing the model to strictly re-order and contextualize verified facts without introducing unlisted technologies.
* **Consequences**: Substantially reduces hallucination risks while producing targeted, ATS-aligned resumes.

### ADR-004: Multi-Stage Node.js 22 Alpine Build
* **Context**: The project targets a single, current LTS runtime for both CI and production, with a small image footprint and no native build toolchain in the final image.
* **Decision**: Use **`node:22-alpine`** for both the builder and runner stages, compile TypeScript in the builder, install production dependencies with `npm ci --omit=dev`, and run as the non-root `node` user.
* **Consequences**: Reproducible builds, a lightweight runtime image (~120MB), and no compiler or dev dependencies in production. The trade-off is that Alpine's musl libc can differ from glibc for native modules; all current dependencies are pure JavaScript.

### ADR-005: Background Outreach Dispatcher + Inbound Webhook Instead of Inline Sends
* **Context**: Sending cold emails inline from `/outreach` gave no daily-cap protection, no follow-up cadence, and no way to stop a sequence when a recruiter replied.
* **Decision**: `/outreach` only **schedules** a row in `email_outreach`. A dispatcher runs every 5 minutes, selects due `scheduled` emails, enforces `OUTREACH_DAILY_CAP` (default 15/day) and `OUTREACH_BATCH_SIZE` (default 10), sends through Resend, stores `provider_message_id`, and queues the next stage (Day 2/5/10). A separate `POST /webhooks/outreach` endpoint (guarded by `OUTREACH_WEBHOOK_SECRET`) marks replies and bounces; a reply cancels all pending follow-ups for that contact.
* **Consequences**: Sends survive bot restarts, sender reputation is protected by a hard daily cap, and follow-ups stop automatically. The trade-off is that delivery depends on the background interval and on an external provider (or forwarding rule) calling the webhook.

### ADR-006: RLS + Sanitized Views for the Browser Dashboard
* **Context**: The previous dashboard shipped with a placeholder project URL and a service-role key pattern that would expose CV text, contact emails, and email bodies if copied into the browser.
* **Decision**: Enable RLS on every table. The bot keeps the service-role key server-side. The dashboard uses the anon key and may only read `jobs`, `programmes`, `scholarships`, `dashboard_applications`, and `dashboard_outreach`. The views intentionally omit CV text, tailored summaries, contact emails, and email bodies.
* **Consequences**: A leaked dashboard key cannot read sensitive personal data. Any new dashboard feature must go through a view or a public table, which is a deliberate friction point.
* **Superseded in part by migration 003**: the anon key turned out to expose the pipeline itself (jobs, match notes, outreach subjects) to anyone who loaded `config.js`. The anon role now reads nothing; the dashboard signs in with Supabase Auth and RLS allows reads only for users in `dashboard_owners` (checked by `public.is_owner()`). The views run with `security_invoker` so those policies apply to them.

### ADR-007: Never Fabricate Recruiter Email Addresses
* **Context**: Guessed addresses such as `recruiting@company.com` produce hard bounces, which damage domain reputation and can suspend a Resend account.
* **Decision**: `leadFinder.ts` may create a proposed contact with `email: null` and `confidence_score: 0.2`, but `/outreach` refuses to schedule anything until the user supplies a verified address (or an existing contact already has one).
* **Consequences**: Outreach volume is lower, but every send targets a real inbox and reply/bounce metrics stay meaningful.

### ADR-008: Persist AI Job Evaluations on the Job Row
* **Context**: `/jobs` re-evaluated the same listings on every call, paying Gemini latency and quota repeatedly, while the dashboard and Google Sheet had no score to display.
* **Decision**: Persist `match_score`, `matched_skills`, `skill_gaps`, `red_flags`, `fit_summary`, and `evaluated_at` on `jobs`; reuse the stored evaluation for 7 days unless `/jobs rescore` forces a refresh.
* **Consequences**: Faster `/jobs`, consistent scores across Telegram/dashboard/Sheets, and a clear cache-invalidation command. Stale scores are possible for up to 7 days.
