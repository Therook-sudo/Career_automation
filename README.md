# 🚀 Autonomous DevOps Career Pipeline & MSc Scholarship Tracker

[![TypeScript](https://img.shields.io/badge/TypeScript-5.5-blue.svg)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-v22-green.svg)](https://nodejs.org/)
[![Supabase](https://img.shields.io/badge/Supabase-PostgreSQL-emerald.svg)](https://supabase.com/)
[![Telegram](https://img.shields.io/badge/Telegram-Telegraf-blue.svg)](https://telegraf.js.org/)
[![Docker](https://img.shields.io/badge/Docker-Containers-blue.svg)](https://www.docker.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

An end-to-end, automation-heavy AI system designed for **DevOps, Cloud, SRE, and DevSecOps professionals**. 

The repository implements two connected autonomous pipelines managed via a **Telegram Bot**, a **Self-Hosted Web Dashboard**, and **Live Google Sheets Synchronization**:

1. **System A – Career Pipeline**: Automated job sourcing (RemoteOK, WeWorkRemotely, Google Alerts RSS), AI match scoring (1–5⭐), skill gap analysis, AI resume tailoring (0% hallucination), recruiter lead discovery, cold email outreach sequences (Resend API), STAR interview prep, and application portal form answer assistance.
2. **System B – Scholarship & School Tracker**: Sourcing for international MSc programmes (SECCLO Erasmus Mundus, EIT Digital Cloud, KTH Cybersecurity, DAAD Germany), AI document checklist extraction, customized Statement of Purpose (SOP) generation with style guide grounding, and deadline alerts.

---

## 🏗️ System Architecture

```mermaid
flowchart TD
    subgraph Sourcing ["1. Sourcing Layer"]
        A[RemoteOK / WeWorkRemotely RSS / Google Alerts RSS] -->|Automated Scrapers| B[(Supabase PostgreSQL)]
        C[Erasmus Mundus / DAAD / University Feeds] -->|Daily Refresh| B
    end

    subgraph Intelligence ["2. AI Orchestration Engine"]
        B --> D[Google Gemini 2.5 Flash]
        D -->|Match Scoring 1-5⭐ & Skill Gaps| E[Job Evaluator]
        D -->|0% Hallucination Resume Tailoring| F[CV Tailor]
        D -->|STAR Method Prep & Portal Answers| G[Interview & Form Assistant]
        D -->|SOP & Checklist Generator| H[School Assistant]
    end

    subgraph Action ["3. Execution & Delivery"]
        F --> I[Resend Email API]
        I -->|Cold Outreach Sequences| J[Recruiters & Hiring Leads]
    end

    subgraph UserInterface ["4. Interface Layer"]
        B <--> K[Telegraf Telegram Bot]
        B <--> L[Nginx Web Dashboard]
        B <--> M[n8n Google Sheets Scheduled Sync]
    end
```

---

## ✨ Core Features

### System A – Career Pipeline
* ⭐ **AI Job Match Scoring (1–5 Stars) & Skill Gap Matrix**: Gemini scores open job listings from 1 to 5 Stars based on candidate fit, highlights matched vs missing skills (e.g. `✅ Matched: Kubernetes, Terraform | ⚠️ Skill Gap: ArgoCD`), and caches the result in `jobs` so the dashboard and Google Sheet can read it without another AI call.
* 🔍 **Multi-Source Job Sourcing + Google Alerts RSS**: Scrapes RemoteOK, WeWorkRemotely, and Google Alerts RSS feeds every 6 hours with URL canonicalisation and deduplication (`UPSERT` on `job_url`). Closed jobs are not re-opened by a later sweep.
* 🎯 **AI Resume Tailoring Engine**: Aligns keywords, re-orders bullet points, and writes 3-sentence executive summaries tailored to target JDs with strict zero-hallucination guardrails. Requires a stored CV and a Gemini key: without them the bot refuses rather than inventing experience.
* 📧 **Automated Cold Email Outreach**: Generates personalized cold emails and a multi-stage follow-up cadence (Day 0, Day 2, Day 5, Day 10) via **Resend API**. A background dispatcher sends due emails every 5 minutes, enforces a **15/day cap**, and queues the next stage after each successful send. Drafts only cite facts from your stored CV; when Gemini is unavailable a plain template with no claims is used. A failed Resend call is retried with exponential backoff (15 min, 30 min, 1 h, ...) and marked `failed` after `OUTREACH_MAX_ATTEMPTS` (default 5).
* 🛑 **Reply/Bounce Webhook**: `POST /webhooks/outreach` cancels pending follow-ups on a reply and marks bounced messages. Resend does not expose recipient replies directly, so the endpoint accepts a generic inbound-email payload (documented below).
* 🔗 **Automated Job Liveness & Dead Board Checker**: Daily health checker probes open job URLs in rotating batches, tracks `last_checked_at`, and marks expired/404 postings as `closed`.
* 🎯 **STAR Method Interview Prep Generator (`/prep`)**: Constructs custom Situation-Task-Action-Result interview stories + technical questions for target jobs.
* ✍️ **Application Form Answer Assistant (`/answer`)**: Writes 60–120 word grounded responses for custom portal form questions (e.g. *"Why Canva?"*, *"Describe a complex cloud problem you solved"*).
* 📄 **Instant CV Update via Telegram**: Use `/resume update <text>`, or paste your CV into the chat and confirm with `/resume confirm` (a pasted message is never saved without confirmation). View it with `/resume`; set the name emails are signed with via `/resume name <full name>`.
* 🔁 **Application Status Tracking (`/status`)**: `/apply` only tailors the CV (status `planning`). Move the application with `/status <job_id> applied|interview|offer|rejected|no_response`; the first move out of `planning` records the real `date_applied`.

### System B – Scholarship & School Application Tracker
* 🎓 **MSc Programme & Scholarship Sourcing**: Tracks top MSc programmes in Cloud Engineering, Information Security, and Computer Science (SECCLO, DAAD, EIT Digital, KTH, Aalto).
* 📋 **AI Document Checklist Parser**: Extracts actionable preparation tasks (Motivation letter, academic recommendation letters, IELTS/TOEFL, apostille) with due dates calculated backwards from the real deadline (or a clearly flagged 3-month estimate). Re-running `/checklist` returns the open tasks instead of duplicating them.
* 📜 **AI Statement of Purpose (SOP) Generator**: Drafts 500–700 word tailored Statements of Purpose connecting candidate's DevOps & Cloud background to university research focus.
* ✍️ **Custom SOP Style Guide (`/sop_sample`)**: Provide a sample SOP or custom writing voice via Telegram, and the AI will mimic your exact structure and tone for all future university SOPs.
* 📅 **Deadline Tracking**: Seeded programmes carry no deadline; set the real one with `/deadline <school_id> YYYY-MM-DD`. `/tasks` lists the nearest pending items (flagging overdue ones) and `/done <task_id>` ticks them off.

### Analytics & Unified Controls
* ⏱️ **Funnel Velocity & Response Latency Analytics**: Calculates real average response speed (days to interview/offer/rejection) from `date_applied` to the latest `/status` change, and ghosting rates (applications submitted >14 days ago still `applied` or `no_response`).
* 📊 **VPS Web Dashboard**: Responsive single-page Kanban application board (`Planning` ➔ `Applied` ➔ `Interviewing` ➔ `Offers/Closed`) with AI match scores and skill gaps. Configured at runtime from `SUPABASE_URL` + `SUPABASE_ANON_KEY`.
* 📈 **Google Sheets Live Sync**: n8n workflow template to auto-sync Supabase data to a live Google Sheet every 15 minutes.
* 🔒 **Private Dashboard**: The dashboard requires a Supabase Auth sign-in, and only accounts listed in `dashboard_owners` can read anything. The anon key (which is public by design) reads nothing.

---

## 🤖 Telegram Bot Commands Reference

| Command | Category | Description |
| :--- | :--- | :--- |
| `/dashboard` | Unified | Displays pipeline overview (Jobs, Applications, Active Interviews, Schools, Pending Tasks). |
| `/jobs` | Career | Displays open jobs with **1-5⭐ AI Match Scores** & Skill Gap Matrix. |
| `/jobs refresh` | Career | Fetches fresh RSS feeds, then displays jobs. |
| `/jobs rescore` | Career | Forces a fresh AI score for the latest jobs. |
| `/jobs_remote` | Career | Filters open remote-only DevOps & Cloud roles. |
| `/fetch_jobs` | Career | Triggers manual job sourcing sweep (RemoteOK, WWR, Google Alerts). |
| `/check_liveness` | Career | Runs health check on job URLs and marks dead/404 postings as closed. |
| `/apply <job_id>` | Career | Tailors CV with Gemini AI and creates a `planning` application record. |
| `/status <job_id> <status>` | Career | Moves an application: `planning`, `applied`, `interview`, `offer`, `rejected`, `no_response`. |
| `/prep <job_id>` | Career | Generates **STAR Method interview stories** & technical questions. |
| `/answer <job_id> <q>` | Career | Generates grounded responses for custom application form questions. |
| `/outreach <job_id> [email]` | Career | Discovers/proposes a recruiter lead and queues the initial cold email. Supply a verified address if the contact has none. |
| `/outreach_pending` | Career | Lists scheduled cold emails waiting to send. |
| `/schools` | School | Lists tracked MSc programmes and university portal links. |
| `/scholarships` | School | Lists fully-funded scholarships, stipends, and application deadlines. |
| `/fetch_schools` | School | Runs the programme/scholarship seed and metadata refresh. |
| `/checklist <school_id>`| School | Generates AI application document checklist and saves to tasks (once per programme). |
| `/deadline <school_id> YYYY-MM-DD` | School | Stores the programme's real application deadline. |
| `/sop <school_id>` | School | Generates tailored Statement of Purpose (SOP) draft. |
| `/sop_sample <text>` | School | Saves your personal sample SOP style guide for future AI drafting. |
| `/tasks` | Unified | Lists active application tasks, IDs, and upcoming deadlines. |
| `/done <task_id>` | Unified | Marks a task completed. |
| `/report` | Unified | Calculates 7-day stats, **real response latency**, **ghosting rates**, offers, and AI synthesis digest. |
| `/resume` | Unified | Displays your baseline candidate CV profile. |
| `/resume update <text>` | Unified | Replaces the baseline CV profile used for AI tailoring. |
| `/resume confirm` | Unified | Saves the CV you just pasted into the chat. |
| `/resume name <full name>` | Unified | Sets the name used to sign emails and SOPs (required before `/outreach`). |
| `/resume headline <text>` | Unified | Sets your one-line professional headline. |

---

## 📊 Google Sheets Sync Setup (4 Tabs)

When setting up your live Google Sheet for automated n8n synchronization, create **4 Tabs** with the following column headers in Row 1:

### Tab 1: `Jobs Pipeline`
`Job Title` | `Company` | `Location` | `Match Score` | `Matched Skills` | `Skill Gaps` | `Fit Summary` | `Status` | `Date Applied` | `Job URL`

### Tab 2: `Cold Outreach`
`Contact Name` | `Role` | `Company` | `Email` | `Subject` | `Sequence Step` | `Status` | `Scheduled Date` | `Sent Date`

### Tab 3: `Schools & Scholarships`
`Programme Name` | `University` | `Country` | `Scholarship Name` | `Coverage` | `Deadline` | `Status` | `Application Link`

### Tab 4: `Tasks`
`Category` | `Description` | `Priority` | `Status` | `Due Date`

Match keys: `Job URL`, `Email`, `Application Link`, and `Description`. Import `n8n/google_sheets_sync_workflow.json`, attach Postgres + Google Sheets credentials, and keep the spreadsheet name aligned with the nodes. A setup note is embedded in the workflow.

---

## 🗄️ Database Schema Summary

The system runs on **Supabase (PostgreSQL)** with the following relational tables:

```sql
jobs                     -- Sourced job listings & tech stack tags
job_applications         -- Application tracking, tailored summaries & keywords
contacts                 -- Recruiter & hiring manager leads
email_outreach           -- Scheduled cold emails & sequence state tracking
programmes               -- MSc University programmes
scholarships             -- Scholarship coverage, eligibility & deadlines
scholarship_applications -- School application statuses & SOP drafts
tasks                    -- Actionable task checklist items & due dates
metrics                  -- Weekly aggregated metrics & AI synthesis reports
user_profile             -- Candidate baseline resume & skill profile
```

*Full DDL script available in [`supabase/schema.sql`](supabase/schema.sql). Existing installations should run the migrations in order: [`001_hardening.sql`](supabase/migrations/001_hardening.sql) (scoring columns, unique constraints, RLS, dashboard views), [`002_bugfixes.sql`](supabase/migrations/002_bugfixes.sql) (outreach retry tracking, programme deadlines, cleanup of placeholder data), and [`003_private_dashboard.sql`](supabase/migrations/003_private_dashboard.sql) (owner-only access).*

The schema enables **Row Level Security** on every table. The Telegram bot uses the service-role key and n8n connects as the table owner; both bypass RLS. The anon role has no access at all. A signed-in user listed in `dashboard_owners` can read `jobs`, `programmes`, `scholarships`, `dashboard_applications` and `dashboard_outreach` (plus the base tables behind those views); nothing is writable from the browser.

---

## 🛠️ Tech Stack & Dependencies

* **Language**: Node.js (v22+ LTS) / TypeScript
* **Database**: Supabase (Managed PostgreSQL)
* **AI Orchestration**: Google Gemini 2.5 Flash (configurable via `GEMINI_MODEL`)
* **Email Senders**: Resend API
* **Automation Workflow**: Self-Hosted n8n (Docker)
* **Interface Layer**: Telegraf Telegram Bot + Nginx Web Dashboard

---

## 🚀 Quickstart & Installation

### 1. Prerequisites
* Node.js v22+ & npm
* Docker & Docker Compose (for VPS deployment)
* Supabase account (Free)
* Telegram Account (for Telegram Bot creation)
* Resend account + verified sending domain (for outreach)

### 2. Local Setup
```bash
# Clone repository
git clone https://github.com/Therook-sudo/Career_automation.git
cd Career_automation

# Install dependencies
npm ci

# Build TypeScript code
npm run build
```

### 3. Database Initialization
1. Log in to your [Supabase Dashboard](https://supabase.com/dashboard).
2. Go to **SQL Editor** ➔ **New Query**.
3. Copy and run the entire contents of [`supabase/schema.sql`](supabase/schema.sql).
4. If you already had a database from an older version, run [`supabase/migrations/001_hardening.sql`](supabase/migrations/001_hardening.sql) and then [`supabase/migrations/002_bugfixes.sql`](supabase/migrations/002_bugfixes.sql) instead of re-creating tables.

### 4. Environment Configuration
Copy `.env.example` to `.env` and fill in your keys:

```env
SUPABASE_URL=https://your-project-id.supabase.co
SUPABASE_SERVICE_ROLE_KEY=your-supabase-service-key
SUPABASE_ANON_KEY=your-supabase-anon-key

TELEGRAM_BOT_TOKEN=123456789:ABCdefGHIjklMNOpqrsTUVwxyZ
TELEGRAM_ALLOWED_USER_ID=123456789

GEMINI_API_KEY=your-google-gemini-api-key
GEMINI_MODEL=gemini-2.5-flash

RESEND_API_KEY=re_your_resend_api_key
OUTREACH_SENDER_EMAIL=outreach@yourdomain.com
OUTREACH_DAILY_CAP=15
OUTREACH_MAX_ATTEMPTS=5
OUTREACH_WEBHOOK_SECRET=<long-random-string-or-empty-to-disable>

GOOGLE_ALERTS_RSS_URLS=https://google.com/alerts/feeds/...
```

`TELEGRAM_ALLOWED_USER_ID` is required: the bot refuses to start without it. The service-role key is server-side only — never put it in `dashboard/config.js`.

### 5. Dashboard Configuration & Login
The dashboard is private: it shows a sign-in screen, and only your account can read data.

1. Run [`supabase/migrations/003_private_dashboard.sql`](supabase/migrations/003_private_dashboard.sql) (already included in `schema.sql` for new installs).
2. In Supabase, **Authentication > Sign In / Providers**: turn **off** "Allow new users to sign up".
3. **Authentication > Users > Add user**: create your login with a strong password (tick auto-confirm).
4. Copy the new user's UID and run in the SQL Editor:
   ```sql
   INSERT INTO dashboard_owners (user_id) VALUES ('<your-user-uid>');
   ```
5. Only serve the dashboard over **HTTPS** (e.g. `https://pipeline.yourdomain.com` behind host Nginx + TLS), since the password is sent from the browser.

For local viewing, copy `dashboard/config.example.js` to `dashboard/config.js`, fill in your Supabase URL + **anon** key, run `npm run dashboard:vendor` (copies the Supabase browser client into `dashboard/vendor/`), and serve the `dashboard/` folder over HTTP. In Docker, the dashboard container generates `config.js` from `SUPABASE_URL` and `SUPABASE_ANON_KEY` at startup, and the image build vendors a pinned `@supabase/supabase-js` instead of loading it from a CDN.

### 6. Run Locally
```bash
npm run dev
```

---

## 🐳 Docker VPS Deployment

The stack (Telegram bot, self-hosted n8n, Nginx web dashboard) runs with Docker Compose behind the host's Nginx + TLS.

### Automatic deploys
Every push to `main` (except docs-only, `*.md` or `n8n/` changes) runs CI and then deploys over SSH via [`deploy/deploy.sh`](deploy/deploy.sh):

1. **Build first:** new images are built while the current containers keep serving.
2. **Swap only what changed:** `docker compose up -d` recreates only services whose image or config changed. A bot-only change restarts the bot for a few seconds; n8n and the dashboard stay up. There is no `docker compose down`.
3. **Health-gated:** the deploy waits for the bot's `/health` check, which only passes once Telegram has authenticated the bot.
4. **Automatic rollback:** if the new release never turns healthy, the server checks out the previous commit, rebuilds, restarts, and the GitHub run is marked failed.
5. **Telegram notice:** you get a message on success, rollback, or failure, listing any **new SQL migrations** you still need to run in Supabase.

To deploy by hand on the server: `cd /root/career_automation && bash deploy/deploy.sh "$(git rev-parse HEAD)"`.

**Pin n8n:** set `N8N_VERSION` in `.env` (or the `ENV_FILE` secret) to the version already running (`docker exec n8n_pipeline n8n --version`). n8n migrates its database on upgrade and cannot be downgraded, so bump it deliberately.

### Server Ports & Subdomains
* 🤖 **Telegram Bot**: `pipeline_bot`, health at `127.0.0.1:3011/health` (internal only).
* 🔔 **Outreach Webhook**: `https://pipeline.therook.xyz/webhooks/outreach` → `127.0.0.1:3011` (enabled when `OUTREACH_WEBHOOK_SECRET` is set).
* 💻 **Web Dashboard**: `https://pipeline.therook.xyz` → `127.0.0.1:8080` (private, sign-in required).
* ⚙️ **n8n Automation**: `https://n8n.therook.xyz` → `127.0.0.1:5678`.

Every port is bound to `127.0.0.1`; only the host Nginx is public. Reference host Nginx sites (TLS via certbot, HSTS, WebSocket support for n8n) are in [`deploy/nginx/`](deploy/nginx/). The dashboard container sets its own Content-Security-Policy and security headers ([`dashboard/nginx.conf`](dashboard/nginx.conf)).

### Reply/Bounce Webhook Contract

Point your inbound-email provider (or a forwarding rule) at:

```http
POST /webhooks/outreach
x-webhook-secret: <OUTREACH_WEBHOOK_SECRET>
Content-Type: application/json
```

```json
{ "type": "contact.replied", "email": "recruiter@company.com" }
```

The secret is accepted only in the `x-webhook-secret` header (not as a `?secret=` query parameter). A reply marks the contact's sent outreach as `replied` and cancels pending follow-ups. Resend-style bounce events are also accepted:

```json
{ "type": "email.bounced", "data": { "email_id": "resend-message-id" } }
```

---

## 🔒 Safeguards & Ethical AI Guidelines

1. **Strict Anti-Hallucination**: Resume tailoring, interview prep, portal answers, outreach drafts, and SOP generation are grounded in `user_profile`; there are no fallback templates that claim experience, and generators refuse to run without a stored CV. They re-word and re-prioritize existing candidate facts without inventing credentials.
2. **Outreach Daily Caps**: The dispatcher enforces a maximum of 15 cold emails/day (`OUTREACH_DAILY_CAP`) to protect email domain sender reputation.
3. **Auto-Stop Sequences**: The `/webhooks/outreach` endpoint marks replies and cancels pending follow-ups; bounced messages are marked and never retried automatically. Failed API sends are retried with backoff, then marked `failed`.
4. **No Fabricated Recruiter Emails**: `/outreach` proposes a contact but refuses to send until you supply a verified address, avoiding bounce damage.
5. **Scraping Compliance**: Uses official RSS feeds, the RemoteOK public API, and Google Alerts XML streams; no headless-browser bypass of bot protection.
6. **Private Dashboard**: The anon key reads nothing; the dashboard requires sign-in and an entry in `dashboard_owners`. Sensitive tables are never exposed to the browser.
7. **Fail-Closed Bot Auth**: The bot will not start without `TELEGRAM_ALLOWED_USER_ID`.

---

## 📜 License

This project is licensed under the [MIT License](LICENSE).
