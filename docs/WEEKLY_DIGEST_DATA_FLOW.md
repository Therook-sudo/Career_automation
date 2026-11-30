# 📊 Path Pilot — Weekly Digest & Funnel Velocity Data Flow Walkthrough
## Performance Metrics, Response Latency, Ghosting Rates, and AI Synthesis (CA-004)

## 1. Overview & Architectural Scope
This document provides an end-to-end trace of the **Weekly Digest & Funnel Velocity Engine** within Path Pilot.

Unlike the single-entity lifecycle journeys (Career Sourcing in CA-002 and Scholarship Tracking in CA-003), the weekly digest is the **cross-cutting analytical journey** that bridges operational tables across the system (`jobs`, `job_applications`, `email_outreach`, `metrics`). It transforms rolling time-window operational events into structured velocity metrics, ghosting risk calculations, strategic AI synthesis, and historical table rollups.

All components, database schemas, and service contracts align strictly with [`docs/COMPONENT_MAP.md`](./COMPONENT_MAP.md).

---

## 2. End-to-End Sequence Diagram

```mermaid
sequenceDiagram
    autonumber
    participant User as Candidate / User<br/>(Telegram Client)
    participant Bot as Telegraf Bot Worker<br/>(src/bot/index.ts)
    participant Engine as Metrics Engine<br/>(metricsEngine.ts)
    participant DB as Persistence Layer<br/>(Supabase PostgreSQL)
    participant LLM as Google Gemini API<br/>(gemini-2.5-flash)

    Note over User,Bot: Step 1: Digest Request Invocation
    User->>Bot: /report
    Bot->>User: "📊 Computing 7-Day Performance Metrics & Funnel Velocity..."
    Bot->>Engine: computeWeeklyMetrics()

    Note over Engine,DB: Step 2: Windowed & Snapshot Queries
    Engine->>Engine: Compute weekStart (now - 7d) & fourteenDaysAgo (now - 14d)

    Engine->>DB: SELECT COUNT FROM jobs WHERE created_at >= weekStart
    DB-->>Engine: sourcedJobsCount
    Engine->>DB: SELECT COUNT FROM job_applications WHERE status IN (submitted) AND date_applied >= weekStart
    DB-->>Engine: applicationsSentCount
    Engine->>DB: SELECT COUNT FROM job_applications WHERE status IN ('interview','offer','rejected') AND last_update >= weekStart
    DB-->>Engine: responsesReceivedCount
    Engine->>DB: SELECT COUNT FROM job_applications WHERE status = 'interview'
    DB-->>Engine: interviewsCount (all-time active snapshot)
    Engine->>DB: SELECT COUNT FROM job_applications WHERE status = 'offer' AND last_update >= weekStart
    DB-->>Engine: offersCount (this week)
    Engine->>DB: SELECT COUNT FROM job_applications WHERE status IN ('applied','interview','offer','rejected','no_response')
    DB-->>Engine: submittedAllTime (offer-rate denominator)
    Engine->>DB: SELECT COUNT FROM job_applications WHERE status = 'offer'
    DB-->>Engine: offersAllTime (offer-rate numerator)
    Engine->>DB: SELECT COUNT FROM email_outreach WHERE status = 'sent' AND sent_at >= weekStart
    DB-->>Engine: outreachSentCount
    Engine->>DB: SELECT COUNT FROM email_outreach WHERE status = 'replied' AND created_at >= weekStart
    DB-->>Engine: outreachRepliedCount
    Engine->>DB: SELECT COUNT, channel = 'linkedin_dm' FROM email_outreach (sent / replied this week)
    DB-->>Engine: dmSentCount, dmRepliedCount
    Engine->>DB: SELECT COUNT FROM job_applications WHERE status IN (submitted) AND date_applied <= fourteenDaysAgo
    DB-->>Engine: totalOlderApps (ghosting denominator)
    Engine->>DB: SELECT COUNT FROM job_applications WHERE status IN ('applied','no_response') AND date_applied <= fourteenDaysAgo
    DB-->>Engine: ghostedApps (ghosting numerator)
    Engine->>DB: SELECT date_applied, last_update WHERE status IN ('interview','offer','rejected') AND date_applied IS NOT NULL AND last_update >= weekStart
    DB-->>Engine: response timing rows

    Note over Engine,Engine: Step 3: Mathematical Metric Reductions
    Engine->>Engine: Compute emailReplyRate = (replied / sent) * 100
    Engine->>Engine: Compute dmReplyRate = (dmReplied / dmSent) * 100
    Engine->>Engine: Compute acceptanceRate = (offersAllTime / submittedAllTime) * 100
    Engine->>Engine: Compute ghostingRate = (ghosted / totalOlder) * 100
    Engine->>Engine: Compute avgResponseDays as mean((last_update - applied_at) / 1 day)

    Note over Engine,LLM: Step 4: AI Strategic Synthesis
    alt Gemini AI Available (genAI != null)
        Engine->>LLM: Prompt gemini-2.5-flash with weekly stats & funnel rates
        LLM-->>Engine: 3-paragraph executive summary insights
    else Non-AI Fallback (Missing API Key)
        Engine->>Engine: Format deterministic template summary
    else AI Runtime Error (Catch block)
        Engine->>Engine: Format concise activity fallback string
    end

    Note over Engine,DB: Step 5: Historical Metrics Rollup Persistence
    Engine->>DB: UPSERT into metrics (category: 'job', week_start: weekStart, onConflict: category,week_start)
    DB-->>Engine: Rollup persisted

    Note over Engine,User: Step 6: Response Delivery to Candidate
    Engine-->>Bot: WeeklyMetricsReport object
    Bot->>User: Render formatted Markdown report with counts, rates, latency, and AI synthesis
```

---

## 3. Detailed Step-by-Step Data Flow

### Step 1: User Request Invocation
* **Trigger Type**: User-initiated on-demand.
* **Executing Component**: `Telegraf Telegram Bot Worker` (`src/bot/index.ts:468-493`).
* **User Input**: Slash command `/report`.
* **Immediate Acknowledgement**:
  The bot sends an initial status message:
  `"📊 *Computing 7-Day Performance Metrics & Funnel Velocity...*"`

---

### Step 2: Window Calculations & Sequential Multi-Table Queries
* **Executing Component**: `Weekly Metrics & Velocity Engine` (`src/services/metricsEngine.ts`).
* **Time Windows Established**:
  * $\text{now} = \text{new Date()}$
  * $\text{weekStart} = \text{now} - 7\text{ days}$ ($\text{toISOString()}$)
  * $\text{fourteenDaysAgo} = \text{now} - 14\text{ days}$ ($\text{toISOString()}$)

#### Exact Query Tracing & Windows:
`metricsEngine.ts` executes a series of `await` count queries plus one timing query:

| Metric Name | Table Sourced | SQL Filter / Criteria | Time Window Covered | Metric Purpose |
| :--- | :--- | :--- | :--- | :--- |
| **`sourcedJobsCount`** | `jobs` | `.gte('created_at', weekStartStr)` | Past 7 Days (`[now-7d, now]`) | Sourcing volume & feed throughput |
| **`applicationsSentCount`** | `job_applications` | `.in('status', SUBMITTED_STATUSES).gte('date_applied', weekStartStr)` | Past 7 Days (`[now-7d, now]`) | Applications actually submitted (set via `/status`) |
| **`responsesReceivedCount`** | `job_applications` | `.in('status', ['interview','offer','rejected']).gte('last_update', weekStartStr)` | Past 7 Days | Responses received (any outcome) |
| **`interviewsCount`** | `job_applications` | `.eq('status', 'interview')` | **All-Time Active Snapshot** | Current active interview pipeline load |
| **`offersCount`** | `job_applications` | `.eq('status', 'offer').gte('last_update', weekStartStr)` | Past 7 Days | Offers received this week |
| **`submittedAllTime`** | `job_applications` | `.in('status', ['applied','interview','offer','rejected','no_response'])` | All-Time | Offer-rate denominator |
| **`offersAllTime`** | `job_applications` | `.eq('status', 'offer')` | All-Time | Offer-rate numerator |
| **`outreachSentCount`** | `email_outreach` | `.eq('status', 'sent').gte('sent_at', weekStartStr)` | Past 7 Days (`sent_at >= weekStart`) | Outbound recruiter outreach volume |
| **`outreachRepliedCount`** | `email_outreach` | `.eq('status', 'replied').gte('created_at', weekStartStr)` | Outreach Created in Past 7 Days | Cohort-filtered recruiter engagement count |
| **`dmSentCount`** | `email_outreach` | `.eq('channel','linkedin_dm').eq('status','sent').gte('sent_at', weekStartStr)` | Past 7 Days | LinkedIn DM volume |
| **`dmRepliedCount`** | `email_outreach` | `.eq('channel','linkedin_dm').eq('status','replied').gte('created_at', weekStartStr)` | Outreach Created in Past 7 Days | LinkedIn DM reply count |
| **`totalOlderApps`** | `job_applications` | `.in('status', SUBMITTED_STATUSES).lte('date_applied', fourteenDaysAgo.toISOString())` | Submitted $\ge 14$ days ago | Denominator for ghosting rate |
| **`ghostedApps`** | `job_applications` | `.in('status', ['applied', 'no_response']).lte('date_applied', fourteenDaysAgo.toISOString())` | Submitted $\ge 14$ days ago | Unresponsive applications numerator |
| **response timing rows** | `job_applications` | `.in('status', ['interview','offer','rejected']).gte('last_update', weekStartStr).limit(500)` | Past 7 Days | Real average response latency |

> **Architectural Note on `outreachRepliedCount` & Cohort Filtering**:
> In `metricsEngine.ts`, `outreachRepliedCount` filters by `.gte('created_at', weekStartStr)` because `email_outreach` has no dedicated `replied_at` column. Consequently:
> * It measures a **7-day creation cohort** (how many outreach records *created in the past 7 days* currently have `status = 'replied'`).
> * A reply today to an email created 3 weeks ago is filtered out of this week's count.
> * Using this cohort filter avoids $> 100\%$ reply rates when low weekly send volume meets lagged replies, but introduces right-censoring lag. Adding `replied_at` would allow event-window measurement.

---

### Step 3: Mathematical Metric Reductions & Number Formatting

1. **Cold Email Reply Rate (`emailReplyRate`)**:
   $$\text{emailReplyRate} = \begin{cases} \text{Number}\left(\left(\frac{\text{outreachRepliedCount}}{\text{outreachSentCount}} \times 100\right)\text{.toFixed(1)}\right) & \text{if } \text{outreachSentCount} > 0 \\ 0 & \text{if } \text{outreachSentCount} = 0 \end{cases}$$
   *Formatting Behavior*: `toFixed(1)` outputs a 1-decimal string (e.g. `"25.0"` or `"16.7"`), and wrapping with `Number(...)` casts it back to a JavaScript number. Integer percentages trim trailing zeros (e.g., `Number("25.0")` evaluates to `25` and renders as `25%`), whereas fractional percentages preserve their decimal (e.g., `Number("16.7")` renders as `16.7%`).

2. **Ghosting Rate (`ghostingRate`)**:
   Calculates the percentage of applications older than 14 days that remain stalled in `'applied'` status:
   $$\text{ghostingRate} = \begin{cases} \text{Number}\left(\left(\frac{\text{ghostedApps}}{\text{totalOlderApps}} \times 100\right)\text{.toFixed(1)}\right) & \text{if } \text{totalOlderApps} > 0 \\ 0 & \text{if } \text{totalOlderApps} = 0 \end{cases}$$

3. **Average Response Latency (`avgResponseDays`)**:
   * Computed from responded applications in the window (`interview`, `offer`, `rejected`):
     $$\text{avgResponseDays} = \frac{1}{N}\sum_{i=1}^{N} \frac{\text{last\_update}_i - (\text{date\_applied}_i \ \text{or} \ \text{created\_at}_i)}{1\text{ day}}$$
   * Durations outside `[0, 365]` days are discarded as bad data. When no responses exist, the value is `0` and the bot renders `no responses yet` rather than a fabricated baseline.
4. **Offer / Acceptance Rate (`acceptanceRate`)**:
   $$\text{acceptanceRate} = \frac{\text{offersAllTime}}{\text{submittedAllTime}} \times 100$$
   * Zero when `submittedAllTime = 0`.
5. **LinkedIn DM Reply Rate (`dmReplyRate`)**:
   * Same cohort logic as email replies, scoped to `channel = 'linkedin_dm'`.

---

### Step 4: AI Strategic Synthesis & Degradation States

* **Executing Component**: `metricsEngine.ts` calling `gemini-2.5-flash`.

#### Path A: Gemini AI Available (`genAI != null`)
* Sends prompt with computed weekly numbers, requesting a 3-paragraph executive coaching summary (150 words max) highlighting traction, funnel velocity, and actionable advice.
* Output is stored in `aiInsights` and delivered in the report.

#### Path B: Non-AI Fallback (`!genAI`, Missing API Key)
* Formats a deterministic template string directly injecting the computed metrics:
  ```text
  This week you sourced <sourcedJobsCount> jobs, submitted <applicationsSentCount> applications, and sent <outreachSentCount> cold emails with a <emailReplyRate>% reply rate. Average time to response: <avgResponseDays> days (or "no responses yet"). Ghosting rate: <ghostingRate>%. Keep building momentum!
  ```

#### Path C: AI Runtime Error (API Rate Limit, Timeout, Network Drop)
* The catch block logs `console.error('⚠️ Gemini Metrics digest error:', err.message)` and assigns a concise activity fallback string:
  ```text
  Sourced <sourcedJobsCount> jobs and submitted <applicationsSentCount> applications this week with <interviewsCount> active interviews.
  ```
* The function recovers gracefully and proceeds directly to database persistence.

---

### Step 5: Historical Metrics Rollup vs. Live Recomputed Figures

#### Figures Recomputed Live on Each `/report` Request:
* All raw query counts (`sourcedJobsCount`, `applicationsSentCount`, `responsesReceivedCount`, `interviewsCount`, `outreachSentCount`, `outreachRepliedCount`).
* Dynamic ratios (`emailReplyRate`, `ghostingRate`).
* Generated `aiInsightsSummary`.

#### Figures Persisted into Historical Storage (`metrics` table):
* At the conclusion of the calculation, `metricsEngine.ts` writes a weekly rollup record into PostgreSQL:
  ```typescript
  await supabase.from('metrics').upsert(
    {
      category: 'job',
      week_start: weekStart.toISOString().split('T')[0],
      week_end: now.toISOString().split('T')[0],
      applications_count: applicationsSentCount || 0,
      responses_count: responsesReceivedCount || 0,
      interviews_count: interviewsCount || 0,
      offers_count: offersCount || 0,
      email_reply_rate: emailReplyRate,
      dm_reply_rate: dmReplyRate,
      acceptance_rate: acceptanceRate,
      ai_insights_summary: aiInsights
    },
    { onConflict: 'category,week_start' }
  );
  ```
* **Conflict Resolution**: The table constraint `UNIQUE(category, week_start)` ensures that repeated requests within the same 7-day period update the existing record rather than generating duplicate weekly rows.

---

### Step 6: User-Facing Report Presentation

The bot renders the finalized Markdown message to Telegram (e.g. with 1 reply out of 4 sent, rendering `25%`):

```text
🤖 Weekly Performance & Funnel Velocity Synthesis
📅 Period: 2026-09-13 to 2026-09-20

📈 Activity & Funnel Metrics:
• Sourced Jobs: 14
• Applications Submitted: 6
• Recruiter Cold Emails Sent: 4
• Cold Email Reply Rate: 25%
• Active Interviews: 2
• Offers This Week: 0
• Offer Rate (all-time): 12.5%
• Avg Response Latency: 3.2 days
• Ghosting Rate (>14d): 16.7%

💡 AI Insights & Strategic Synthesis:
Your application velocity remained strong this week with 6 new submissions focused on Kubernetes and Cloud Platform roles. Outreach response conversion reached 25%, indicating high relevance in your tailored cold messages. 

With 2 active interviews in flight, prioritize interview preparation using /prep. Consider re-engaging the 16.7% ghosted applications with follow-up sequences.
```

> If no responded applications exist, the bot renders `Avg Response Latency: no responses yet`.

---

## 4. Edge Case: Behavior in an All-Zero Week

When the system is run in a fresh deployment or during a week with zero activity (no jobs fetched, no applications sent, no outreach, no interviews):

1. **Query Counts**:
   * `sourcedJobsCount = 0`, `applicationsSentCount = 0`, `responsesReceivedCount = 0`
   * `interviewsCount = 0`, `offersCount = 0`, `submittedAllTime = 0`, `offersAllTime = 0`
   * `outreachSentCount = 0`, `outreachRepliedCount = 0`, `dmSentCount = 0`, `dmRepliedCount = 0`
   * `totalOlderApps = 0`, `ghostedApps = 0`
2. **Safe Mathematical Reductions**:
   * `emailReplyRate = 0`, `dmReplyRate = 0`, `acceptanceRate = 0` (zero-division guards).
   * `ghostingRate = 0` (zero-division guard on `totalOlderApps`).
   * `avgResponseDays = 0` (no responded applications) and the bot renders `no responses yet`.
3. **Persisted Record in `metrics` Table**:
   * `applications_count: 0`, `responses_count: 0`, `interviews_count: 0`, `offers_count: 0`, `email_reply_rate: 0`, `dm_reply_rate: 0`, `acceptance_rate: 0`.
4. **Delivered Output Across Degradation States**:
   * **When Gemini AI is active (`genAI != null`)**: The bot delivers dynamic LLM synthesis reflecting the zero-metric stats (e.g., encouraging the user to initiate job sourcing with `/fetch_jobs` and outreach with `/outreach`).
   * **When `GEMINI_API_KEY` is missing (`!genAI`)**: The bot delivers the deterministic fallback template:
     ```text
     🤖 Weekly Performance & Funnel Velocity Synthesis
     📅 Period: 2026-09-13 to 2026-09-20

     📈 Activity & Funnel Metrics:
     • Sourced Jobs: 0
     • Applications Submitted: 0
     • Recruiter Cold Emails Sent: 0
     • Cold Email Reply Rate: 0%
     • Active Interviews: 0
     • Offers This Week: 0
     • Offer Rate (all-time): 0%
     • Avg Response Latency: no responses yet
     • Ghosting Rate (>14d): 0%

     💡 AI Insights & Strategic Synthesis:
     This week you sourced 0 jobs, submitted 0 applications, and sent 0 cold emails with a 0% reply rate. Average time to response: no responses yet. Ghosting rate: 0%. Keep building momentum!
     ```
   * **When Gemini throws at runtime (catch block)**: The summary block renders:
     ```text
     💡 AI Insights & Strategic Synthesis:
     Sourced 0 jobs and submitted 0 applications this week with 0 active interviews.
     ```

---

## 5. Summary Data Contract Matrix

| Stage | Sourced Component / Table | Target Consumer | Input Contract | Output Contract |
| :--- | :--- | :--- | :--- | :--- |
| **1. Request** | Telegram Client | `bot/index.ts` | `/report` slash command | Calls `computeWeeklyMetrics()` |
| **2. Aggregation** | `jobs`, `job_applications`, `email_outreach` | `metricsEngine.ts` | Count queries plus one response-timing query, with timestamp & status filters | Raw numerical counts and timing rows |
| **3. Metric Reduction** | In-Memory Calculations | `metricsEngine.ts` | Raw counts and timing rows | `emailReplyRate`, `dmReplyRate`, `acceptanceRate`, `ghostingRate`, `avgResponseDays` (0 when no responses) |
| **4. AI Synthesis** | `metricsEngine.ts` & `gemini-2.5-flash` | In-Memory Object | Calculated metrics payload | 3-paragraph executive narrative string |
| **5. Rollup Storage** | `metricsEngine.ts` | `metrics` PostgreSQL table | Category `'job'` and computed weekly stats | Upserted row in `metrics` table (`UNIQUE(category, week_start)`) |
| **6. Delivery** | `metricsEngine.ts` | Telegram Client | `WeeklyMetricsReport` object | Formatted Markdown summary with activity breakdown and strategic guidance |
