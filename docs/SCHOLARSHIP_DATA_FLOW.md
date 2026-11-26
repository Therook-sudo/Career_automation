# 🎓 Path Pilot — Scholarship & MSc Tracker Data Flow Walkthrough
## Tracking Scholarships, Generating Checklists, and Drafting Statements of Purpose (CA-003)

## 1. Overview & Architectural Scope
This document defines the complete end-to-end data flow for the **Scholarship and MSc Programme Tracker** within Path Pilot. 

Unlike the career pipeline—which operates on high-frequency scraping of fast-decaying job listings—the scholarship pipeline operates on a **curated seasonal intake and deadline-driven pattern**:
1. **Fixed-Horizon Intake**: Seeded university programmes and linked scholarship opportunities. A placeholder deadline is only generated when a scholarship row is first inserted; existing deadlines are preserved on refresh.
2. **Reverse Deadline Scheduling**: Admission tasks are scheduled backwards from the linked scholarship deadline (or a `now + 3 months` fallback when no deadline exists) using extracted buffer days.
3. **Application State & Asset Tracking**: Generates structured document checklists in `tasks` and customized Statement of Purpose (SOP) drafts in `scholarship_applications`.

All components, database schemas, and service contracts align strictly with [`docs/COMPONENT_MAP.md`](./COMPONENT_MAP.md).

---

## 2. End-to-End Sequence Diagram

```mermaid
sequenceDiagram
    autonumber
    participant Seed as Curated Programme Data<br/>(SEED_PROGRAMMES)
    participant Fetcher as Scholarship & Programme Sourcing Engine<br/>(scholarshipFetcher.ts)
    participant DB as Persistence & Data Storage Layer<br/>(Supabase PostgreSQL)
    participant Bot as Telegraf Telegram Bot Worker<br/>(src/bot/index.ts)
    participant User as Candidate / Applicant<br/>(Telegram Client)
    participant Checklist as Document Checklist Generator<br/>(checklistGenerator.ts)
    participant SOP as Statement of Purpose (SOP) Generator<br/>(sopGenerator.ts)
    participant LLM as AI Orchestration Engine<br/>(gemini-2.5-flash)

    Note over Seed,Fetcher: Step 1: Programme & Scholarship Sourcing (startup, daily refresh, /fetch_schools)
    Fetcher->>Seed: Read SEED_PROGRAMMES array
    Fetcher->>DB: UPSERT into programmes (onConflict: main_link)
    DB-->>Fetcher: Programme record persisted
    opt When is_fully_funded == true
        Fetcher->>DB: Look up scholarship by application_link
        alt Scholarship exists
            Fetcher->>DB: UPDATE metadata, preserve existing deadline
        else Scholarship is new
            Fetcher->>DB: INSERT scholarship (deadline placeholder: now + 4m)
        end
        DB-->>Fetcher: Linked scholarship record persisted
    end

    Note over User,Bot: Step 2: Opportunity Discovery & Inspection (User-Initiated)
    User->>Bot: /schools or /scholarships
    Bot->>DB: SELECT programmes / scholarships ORDER BY deadline/created_at LIMIT 5
    DB-->>Bot: Returns opportunities array
    Bot->>User: Render formatted cards with Funding status, Deadlines & UUIDs

    Note over User,Bot: Step 3: User Decision Gate & Action Selection
    User->>User: Selects target programme UUID (<school_id>)

    alt Action Path A: Generate Admission Checklist
        User->>Bot: /checklist <school_id>
        Bot->>User: "🧠 Generating AI Application Checklist for School ID: <school_id>..."
        Bot->>Checklist: generateScholarshipChecklist(schoolId)
        Checklist->>DB: SELECT programme WHERE id = schoolId
        Checklist->>DB: SELECT user_profile (via getBaseProfile)
        Checklist->>DB: SELECT / INSERT scholarship_applications (status: 'planning')
        Checklist->>DB: SELECT earliest scholarships.deadline WHERE programme_id
        Checklist->>LLM: Extract tasks with bufferDaysBeforeDeadline & priority
        LLM-->>Checklist: JSON array [{ description, bufferDaysBeforeDeadline, priority }]
        Note over Checklist,DB: Computes dueDate = (scholarship deadline or now + 3m) - bufferDays
        loop For Each Task
            Checklist->>DB: INSERT into tasks (due_date: dueDate, status: 'pending')
        end
        Checklist-->>Bot: Task[] array
        Bot->>User: Render numbered checklist with priorities and calculated due dates

    else Action Path B: Generate Statement of Purpose (SOP)
        User->>Bot: /sop <school_id>
        Bot->>User: "✍️ Generating Tailored Statement of Purpose (SOP) for School ID: <school_id>..."
        Bot->>SOP: generateSopForProgramme(schoolId)
        Note over SOP,DB: Reads raw_resume_text, full_name and parsed_json.sop_sample
        SOP->>DB: SELECT programme & user_profile (raw_resume_text, full_name, parsed_json)
        DB-->>SOP: Candidate experience, sample voice & Programme curriculum
        SOP->>LLM: Generate 500-700 word academic SOP
        LLM-->>SOP: Academic Statement of Purpose text
        SOP->>DB: UPDATE / INSERT scholarship_applications (sop_draft: sopText, status: 'planning')
        SOP-->>Bot: SOP string
        Bot->>User: Render SOP draft preview (up to 3000 chars) & database confirmation
    end

    Note over User,Bot: Step 4: Schedule & Deadline Tracking (On-Demand)
    User->>Bot: /tasks
    Bot->>DB: SELECT * FROM tasks WHERE status = 'pending' ORDER BY due_date ASC LIMIT 5
    DB-->>Bot: Active tasks array
    Bot->>User: Render active deadline schedule ordered chronologically
```

---

## 3. Detailed Step-by-Step Data Flow

### Step 1: Programme & Scholarship Sourcing
* **Trigger Type**: Runs 5 seconds after container startup, every 24 hours, and on demand via `/fetch_schools`.
* **Executing Component**: `Scholarship & Programme Sourcing Engine` (`src/services/scholarshipFetcher.ts`).
* **Input Data**:
  * `SEED_PROGRAMMES` hardcoded array containing European MSc opportunities (e.g., SECCLO Erasmus Mundus, TU Delft Cloud Computing, KTH Cybersecurity, DAAD Germany).
* **Internal Processing**:
  1. Iterates over seed items and executes `UPSERT` on the `programmes` table using `onConflict: 'main_link'`.
  2. For fully funded programmes (`is_fully_funded: true`), looks up an existing scholarship by `application_link`.
  3. **Existing scholarship**: refreshes name/provider/country/coverage/eligibility/tags but **preserves the existing `deadline`**, so restarts never shift a real deadline.
  4. **New scholarship**: inserts a placeholder deadline of **`now + 4 months`** (`deadlineDate.setMonth(now.getMonth() + 4)`). Replace it with the real university deadline in Supabase.
* **Database Mutations**:
  * **`programmes`**: `name`, `university`, `country`, `field`, `degree_level`, `tuition_fee`, `is_fully_funded`, `duration`, `main_link`, `notes`.
  * **`scholarships`**: `programme_id`, `name`, `provider`, `country`, `coverage`, `eligibility_summary`, `deadline`, `application_link`, `tags`.
* **Output / Logging**:
  * Logs to console: `✅ School Sourcing Complete: <N> programmes, <M> scholarships stored.`
  * Returns `{ programmesCount: number, scholarshipsCount: number }`.

---

### Step 2: Opportunity Discovery & Inspection
* **Trigger Type**: User-initiated on-demand via Telegram slash commands.
* **Executing Component**: `Telegraf Telegram Bot Worker` (`src/bot/index.ts:325-384`).
* **User Commands**:
  1. `/schools`: Queries `programmes` table (`order('created_at', { ascending: false }).limit(5)`).
  2. `/scholarships`: Queries `scholarships` table (`order('deadline', { ascending: true }).limit(5)`).
* **User-Facing Presentation**:
  * `/schools` renders tracked MSc programmes:
    ```text
    🎓 MSc Programmes Tracked

    1. SECCLO - Erasmus Mundus Master in Security and Cloud Computing
    🏛 Aalto University & KTH Royal Institute of Technology (Finland & Sweden)
    💰 Funding: Fully Funded
    🆔 ID: `4f3e2b1a-9c8d-4e7f-b2a1-0e9d8c7b6a5f`
    🔗 [Programme Link](https://secclo.aalto.fi/)
    ```
  * `/scholarships` renders fully funded scholarship deadlines (displaying the `now + 4 months` deadline from `scholarships.deadline`):
    ```text
    🏆 Fully-Funded Scholarships

    1. SECCLO - Erasmus Mundus Master in Security and Cloud Computing Scholarship
    🏛 Provider: Aalto University & KTH (Finland & Sweden)
    💰 Coverage: Full Tuition + Monthly Stipend (€900 - €1,400) + Travel
    📅 Deadline: 1/20/2027
    🆔 ID: `8a7b6c5d-4e3f-2a1b-0c9d-8e7f6a5b4c3d`
    ```

---

### Step 3: Candidate Decision Gate & Action Invocation
* **The Decision Point**:
  * The candidate reviews the surfaced programmes or scholarships, selects a target institution, and copies the UUID (`<school_id>`).
  * The candidate can trigger three distinct action paths / user commands:
    1. **Checklist Generation**: `/checklist <school_id>` to convert admission criteria into scheduled tasks.
    2. **SOP Generation**: `/sop <school_id>` to synthesize a university-specific Statement of Purpose.
    3. **Tone Calibration**: `/sop_sample <text>` to save custom writing style samples in `user_profile.parsed_json.sop_sample`. The SOP generator reads this sample and adopts its narrative cadence and structure. `/sop sample <text>` and `/sopsample <text>` are aliases.

---

### Step 4: Checklist Generation & Reverse Deadline Scheduling
* **Trigger Type**: User-initiated via `/checklist <school_id>`.
* **Executing Component**: `Document Checklist Generator` (`src/services/checklistGenerator.ts`) & `Persistence & Data Storage Layer`.
* **Input Data Received & Database Queries**:
  1. `schoolId`: String UUID from command parameter.
  2. Queries `programmes` table: `SELECT * FROM programmes WHERE id = schoolId`.
  3. Queries `user_profile` table via `getBaseProfile()`: `SELECT * FROM user_profile LIMIT 1`.
  4. Queries `scholarship_applications` table: `SELECT id FROM scholarship_applications WHERE programme_id = schoolId`.
  5. Queries `scholarships` for the earliest non-null deadline linked to the programme.
* **Internal Processing & Application Record**:
  1. Checks for existing record in `scholarship_applications` table where `programme_id = schoolId`.
  2. **Conditional Insert Only (No Updates)**: If no record exists, inserts an initial planning record:
     ```typescript
     supabase.from('scholarship_applications').insert({
       programme_id: schoolId,
       status: 'planning',
       date_started: new Date().toISOString()
     })
     ```
     > *Architectural Contract*: `programme_id` is `UNIQUE` in `scholarship_applications` (enforced by `001_hardening.sql` for existing installs), so repeated `/checklist` invocations reuse the same application row. Tasks are still inserted fresh on each call.
  3. **Deadline Derivation**:
     * `checklistGenerator.ts` selects the earliest `scholarships.deadline` for the programme:
       ```typescript
       const { data: linkedScholarship } = await supabase
         .from('scholarships')
         .select('deadline')
         .eq('programme_id', programmeId)
         .not('deadline', 'is', null)
         .order('deadline', { ascending: true })
         .limit(1)
         .maybeSingle();
       ```
     * The real scholarship deadline is used when present; otherwise the generator falls back to `now + 3 months` so tasks are still scheduled.
* **AI Extraction (`gemini-2.5-flash`)**:
  * Sends structured prompt with programme curriculum, university details, and funding status.
  * Requests JSON array of tasks with `bufferDaysBeforeDeadline` and `priority`:
    ```json
    [
      { "description": "Draft & refine Statement of Purpose (SOP) for SECCLO", "bufferDaysBeforeDeadline": 45, "priority": "urgent" },
      { "description": "Request Academic Recommendation Letters from 2 Professors", "bufferDaysBeforeDeadline": 40, "priority": "high" },
      { "description": "Order & Apostille official University Transcripts & Degree Certificate", "bufferDaysBeforeDeadline": 35, "priority": "high" },
      { "description": "Book & take IELTS Academic English Test (Target: 7.0+)", "bufferDaysBeforeDeadline": 30, "priority": "medium" },
      { "description": "Format DevOps CV into Europass / Academic Format", "bufferDaysBeforeDeadline": 20, "priority": "medium" },
      { "description": "Submit online application portal form for Aalto University", "bufferDaysBeforeDeadline": 7, "priority": "urgent" }
    ]
    ```
* **Reverse Due Date Calculation & Persistence**:
  * For each task item, computes:
    $$\text{dueDate} = (\text{scholarship deadline} \ \text{or} \ \text{now} + 3\text{ months}) - \text{bufferDaysBeforeDeadline}$$
  * Inserts record into `tasks` table:
    * `entity_type`: `'scholarship'`
    * `entity_id`: `scholarship_applications.id` (or `programmeId`)
    * `description`: `item.description`
    * `due_date`: `dueDate.toISOString()`
    * `status`: `'pending'`
    * `priority`: `item.priority`
* **User-Facing Delivery**:
  * Telegram bot renders the generated tasks list with priority badges and due dates, prompting the user to view their active schedule with `/tasks`.

---

### Step 5: Statement of Purpose (SOP) Synthesis & Persistence
* **Trigger Type**: User-initiated via `/sop <school_id>`.
* **Executing Component**: `Statement of Purpose (SOP) Generator` (`src/services/sopGenerator.ts`) & `Persistence & Data Storage Layer`.
* **Input Data Received**:
  1. `schoolId`: String UUID.
  2. Queries `programmes` table for target university, country, degree level, and field.
  3. Queries `user_profile` table for `candidateName` (`user_profile.full_name`), `rawProfile` (`user_profile.raw_resume_text`), and `sampleStyle` (`user_profile.parsed_json.sop_sample`).
  > *Architectural Note*: When a sample exists, `sopGenerator.ts` injects it into the prompt with instructions to adopt its narrative cadence, paragraph transitions, and structure.
* **AI Orchestration & Prompt Guardrails**:
  * Prompts `gemini-2.5-flash` to author a 500–700 word academic SOP following a 5-stage structure:
    1. *Introduction & Hook*: Expressing passion for the specific university and degree.
    2. *Technical Background*: Linking candidate's DevOps, Kubernetes, and Cloud experience to academic readiness.
    3. *Curriculum Alignment*: Citing specific labs, coursework, and research focus in the target field.
    4. *Future Career Trajectory*: Outlining long-term goals in Cloud Architecture and Security leadership.
    5. *Tone*: Formal, scholarly, ambitious, and authentic.
* **State Persistence**:
  * Saves complete drafted essay to `scholarship_applications` table:
    * If record exists for `programme_id`: `UPDATE scholarship_applications SET sop_draft = sopText WHERE id = existing.id` (`sopGenerator.ts:80-83`).
    * If new: `INSERT INTO scholarship_applications (programme_id, status, sop_draft, date_started) VALUES (programmeId, 'planning', sopText, now())` (`sopGenerator.ts:85-90`).
* **User-Facing Delivery**:
  * Bot delivers a formatted message containing up to the first 3000 characters of the drafted SOP, confirming full persistence under the `scholarship_applications` record.

---

### Step 6: Task Schedule & Deadline Tracking
* **Trigger Type**: User-initiated on-demand via `/tasks`.
* **Executing Component**: `Telegraf Telegram Bot Worker` (`src/bot/index.ts:440-466`).
* **Database Query**:
  ```typescript
  supabase.from('tasks').select('*').eq('status', 'pending').order('due_date', { ascending: true }).limit(5)
  ```
* **User-Facing Output**:
  ```text
  📅 Active Application Tasks

  1. [URGENT] Draft & refine Statement of Purpose (SOP) for SECCLO
     📅 Due Date: 11/5/2026

  2. [HIGH] Request Academic Recommendation Letters from 2 Professors
     📅 Due Date: 11/10/2026

  3. [HIGH] Order & Apostille official University Transcripts & Degree Certificate
     📅 Due Date: 11/15/2026
  ```

---

## 4. Failure Modes, Edge Cases & Verbatim System Replies

The table below catalogs every potential failure mode across the scholarship lifecycle, detailing the handling mechanism and exact system outputs:

| Scenario / Failure Condition | Triggering Step | Handling Mechanism & Fallback | Verbatim Telegram / Console Reply |
| :--- | :--- | :--- | :--- |
| **Missing Command Argument** | Candidate sends `/checklist` or `/sop` without a UUID. | `src/bot/index.ts:391-393` and `419-421` validate argument presence before querying database. | `⚠️ Usage: /checklist <school_id>`<br>`⚠️ Usage: /sop <school_id>` |
| **Non-Existent School ID** | Candidate supplies invalid or non-existent UUID to either `/checklist <invalid_id>` or `/sop <invalid_id>`. | `checklistGenerator.ts:23-25` (`/checklist`) and `sopGenerator.ts:16-18` (`/sop`) query the `programmes` table; both throw `Error("Programme with ID <id> not found.")`. Command handlers in `src/bot/index.ts:408-411` and `433-436` catch the exception and format user-facing alerts. | `⚠️ Error generating checklist: Programme with ID 00000000-0000-0000-0000-000000000000 not found.`<br>`⚠️ Error generating SOP: Programme with ID 00000000-0000-0000-0000-000000000000 not found.` |
| **Empty Database Tables** | Candidate executes `/schools` or `/scholarships` before startup seed runs. | `src/bot/index.ts:335-337` and `366-368` check for empty query arrays and return guidance. | `📭 No MSc programmes stored in database yet. Use /fetch_schools to load opportunities!`<br>`📭 No scholarships found in database yet. Use /fetch_schools to populate!` |
| **No Pending Tasks Due** | Candidate executes `/tasks` when all tasks are complete or none exist. | `src/bot/index.ts:451-453` checks `tasks` query count. | `🎉 No pending tasks due! You are all caught up.` |
| **Missing `GEMINI_API_KEY` (Checklist)** | Checklist generated without Gemini API credentials configured. | `checklistGenerator.ts:45-54` detects `!genAI` and falls back to a deterministic 6-task standard checklist (SOP [45d, urgent], Reference Letters [40d, high], Transcripts [35d, high], IELTS [30d, medium], Europass CV [20d, medium], Portal Form [7d, urgent]). | Renders standard 6-task checklist with calculated due dates; saves items to `tasks` table with `status: 'pending'`. |
| **Missing `GEMINI_API_KEY` (SOP)** | SOP requested without Gemini API credentials configured. | `sopGenerator.ts:24-36` detects `!genAI` and synthesizes a structured template SOP referencing candidate name, programme, university, and field; persists draft to `scholarship_applications`. | `📜 Statement of Purpose (SOP) Draft Created!` *(Delivers structured template SOP and saves to database)* |
| **Gemini AI API Runtime Error (Checklist)** | Gemini rate limit, quota exhaustion, or invalid JSON response. | `checklistGenerator.ts:84-90` catches error, logs warning to console, and falls back to a 2-task array (Draft SOP [30d, urgent], Recommendation letters [25d, high]), persisting tasks to `tasks`. | Generates 2 fallback tasks and renders confirmation without crashing. Console logs: `⚠️ Gemini Checklist extraction error: <message>`. |
| **Gemini AI API Runtime Error (SOP)** | Gemini rate limit, quota exhaustion, or network disconnect. | `sopGenerator.ts:68-71` catches error, logs to console, and rethrows `err`. `src/bot/index.ts:434-436` catches exception and formats message. | `⚠️ Error generating SOP: <error_message>` |
| **Database Upsert Failure on Sourcing** | Supabase connection issue during startup, scheduled, or `/fetch_schools` seeding. | `scholarshipFetcher.ts` logs the failing record and skips incrementing counters. Startup/scheduled `.catch()` calls in `src/bot/index.ts` log to console; `/fetch_schools` reports failure to the user. | Console logs: `Initial school fetch error: <error_message>` / `Scheduled school fetch error: <error_message>`; `/fetch_schools` replies `⚠️ Failed to complete school sourcing sweep.` |
| **Missing Linked Deadline** | Programme has no scholarship row, or the scholarship deadline is `NULL`. | `checklistGenerator.ts` falls back to `now + 3 months` as the planning horizon. | Checklist is generated normally; due dates are relative to the fallback horizon. |
| **Duplicate Checklist Run** | Candidate runs `/checklist <school_id>` more than once. | `scholarship_applications.programme_id` is `UNIQUE`, so the existing application row is reused and a fresh batch of tasks is inserted. | Renders the new task batch without creating a second application record. |

---

## 5. Summary Data Contract Matrix

| Stage | Producer Component | Consumer Component | Input Data Contract | Output Data Contract |
| :--- | :--- | :--- | :--- | :--- |
| **1. Seed & Sourcing** | `SEED_PROGRAMMES` constant | `Scholarship & Programme Sourcing Engine` (`scholarshipFetcher.ts`) | Hardcoded array of European MSc opportunities | `programmes` records (`onConflict: 'main_link'`); `scholarships` metadata INSERTed with a `now + 4m` placeholder or UPDATEd with the existing deadline preserved |
| **2. Discovery** | `Persistence & Data Storage Layer` (`programmes` & `scholarships` tables) | Candidate (Telegram User) | User commands `/schools` or `/scholarships` | Formatted opportunity cards with funding status, real deadlines, and UUIDs |
| **3. Decision** | Discovery card outputs | Candidate (Telegram User) | Target `school_id` UUID | `/checklist <school_id>`, `/sop <school_id>`, or `/sop_sample <text>` |
| **4. Checklist Engine** | `Document Checklist Generator` (`checklistGenerator.ts`) & `AI Orchestration Engine` (`gemini-2.5-flash`) | `Persistence & Data Storage Layer` (`tasks` & `scholarship_applications` tables) | Target `programme` record, `user_profile` (via `getBaseProfile`), linked `scholarships.deadline`, and `scholarship_applications` | `scholarship_applications` record (`status: 'planning'`) and multiple `tasks` records with `due_date = (scholarship deadline or now + 3m) - bufferDays` |
| **5. SOP Engine** | `Statement of Purpose (SOP) Generator` (`sopGenerator.ts`) & `AI Orchestration Engine` (`gemini-2.5-flash`) | `Persistence & Data Storage Layer` (`scholarship_applications` table) & User | Target `programme` record & `user_profile` (`full_name`, `raw_resume_text`, optional `parsed_json.sop_sample`) | `scholarship_applications.sop_draft` (500–700 word academic essay) and a Telegram preview of up to 3000 characters |
| **6. Task Tracking** | `Persistence & Data Storage Layer` (`tasks` table) | Candidate (Telegram User) | `/tasks` command | 5 nearest pending tasks sorted chronologically by `due_date` |
