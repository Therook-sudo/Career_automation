import { supabase } from '../lib/supabase';
import { genAI, generateText } from '../lib/gemini';

export interface WeeklyMetricsReport {
  weekStart: string;
  weekEnd: string;
  sourcedJobsCount: number;
  applicationsSentCount: number;
  responsesReceivedCount: number;
  interviewsCount: number;
  offersCount: number;
  outreachSentCount: number;
  emailReplyRate: number;
  dmReplyRate: number;
  acceptanceRate: number;
  avgResponseDays: number;
  ghostingRate: number;
  aiInsightsSummary: string;
}

interface ApplicationTimingRow {
  status: string;
  date_applied: string | null;
  created_at: string | null;
  last_update: string | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const RESPONDED_STATUSES = ['interview', 'offer', 'rejected'];
const SUBMITTED_STATUSES = ['applied', 'interview', 'offer', 'rejected', 'no_response'];

function percentage(numerator: number, denominator: number): number {
  return denominator > 0 ? Number(((numerator / denominator) * 100).toFixed(1)) : 0;
}

/**
 * Computes real response latency from job_applications timestamps instead of a
 * hardcoded baseline, then persists the weekly rollup.
 */
async function computeAverageResponseDays(weekStartStr: string): Promise<number> {
  const { data, error } = await supabase
    .from('job_applications')
    .select('status, date_applied, created_at, last_update')
    .in('status', RESPONDED_STATUSES)
    .not('date_applied', 'is', null)
    .gte('last_update', weekStartStr)
    .limit(500);

  if (error || !data) return 0;

  const durations = (data as ApplicationTimingRow[])
    .map((row) => {
      const started = new Date(row.date_applied || '').getTime();
      const responded = new Date(row.last_update || '').getTime();
      if (!Number.isFinite(started) || !Number.isFinite(responded)) return null;
      const days = (responded - started) / DAY_MS;
      return days >= 0 && days <= 365 ? days : null;
    })
    .filter((value): value is number => value !== null);

  if (durations.length === 0) return 0;

  const average = durations.reduce((sum, value) => sum + value, 0) / durations.length;
  return Number(average.toFixed(1));
}

/**
 * Computes 7-day metrics, response latency, ghosting rates, and AI performance digest.
 */
export async function computeWeeklyMetrics(): Promise<WeeklyMetricsReport> {
  const now = new Date();
  const weekStart = new Date(now);
  weekStart.setDate(now.getDate() - 7);

  const fourteenDaysAgo = new Date(now);
  fourteenDaysAgo.setDate(now.getDate() - 14);

  const weekStartStr = weekStart.toISOString();

  // Query stats from Supabase
  const { count: sourcedJobsCount } = await supabase
    .from('jobs')
    .select('*', { count: 'exact', head: true })
    .gte('created_at', weekStartStr);
  // Submitted this week = date_applied in the window. A row created by /apply
  // (CV tailoring) stays in 'planning' with no date_applied until /status.
  const { count: applicationsSentCount } = await supabase
    .from('job_applications')
    .select('*', { count: 'exact', head: true })
    .in('status', SUBMITTED_STATUSES)
    .gte('date_applied', weekStartStr);
  const { count: responsesReceivedCount } = await supabase
    .from('job_applications')
    .select('*', { count: 'exact', head: true })
    .in('status', RESPONDED_STATUSES)
    .gte('last_update', weekStartStr);
  const { count: interviewsCount } = await supabase
    .from('job_applications')
    .select('*', { count: 'exact', head: true })
    .eq('status', 'interview');
  const { count: offersCount } = await supabase
    .from('job_applications')
    .select('*', { count: 'exact', head: true })
    .eq('status', 'offer')
    .gte('last_update', weekStartStr);
  const { count: submittedAllTime } = await supabase
    .from('job_applications')
    .select('*', { count: 'exact', head: true })
    .in('status', SUBMITTED_STATUSES);
  const { count: offersAllTime } = await supabase
    .from('job_applications')
    .select('*', { count: 'exact', head: true })
    .eq('status', 'offer');

  const { count: outreachSentCount } = await supabase
    .from('email_outreach')
    .select('*', { count: 'exact', head: true })
    .eq('status', 'sent')
    .gte('sent_at', weekStartStr);
  const { count: outreachRepliedCount } = await supabase
    .from('email_outreach')
    .select('*', { count: 'exact', head: true })
    .eq('status', 'replied')
    .gte('created_at', weekStartStr);
  const { count: dmSentCount } = await supabase
    .from('email_outreach')
    .select('*', { count: 'exact', head: true })
    .eq('channel', 'linkedin_dm')
    .eq('status', 'sent')
    .gte('sent_at', weekStartStr);
  const { count: dmRepliedCount } = await supabase
    .from('email_outreach')
    .select('*', { count: 'exact', head: true })
    .eq('channel', 'linkedin_dm')
    .eq('status', 'replied')
    .gte('created_at', weekStartStr);

  // Ghosting Rate: of applications submitted more than 14 days ago, the share
  // still sitting in 'applied' (or explicitly marked no_response).
  const { count: totalOlderApps } = await supabase
    .from('job_applications')
    .select('*', { count: 'exact', head: true })
    .in('status', SUBMITTED_STATUSES)
    .lte('date_applied', fourteenDaysAgo.toISOString());
  const { count: ghostedApps } = await supabase
    .from('job_applications')
    .select('*', { count: 'exact', head: true })
    .in('status', ['applied', 'no_response'])
    .lte('date_applied', fourteenDaysAgo.toISOString());

  const ghostingRate = percentage(ghostedApps || 0, totalOlderApps || 0);
  const emailReplyRate = percentage(outreachRepliedCount || 0, outreachSentCount || 0);
  const dmReplyRate = percentage(dmRepliedCount || 0, dmSentCount || 0);
  const acceptanceRate = percentage(offersAllTime || 0, submittedAllTime || 0);
  const avgResponseDays = await computeAverageResponseDays(weekStartStr);
  const latencyLabel = avgResponseDays > 0 ? `${avgResponseDays} days` : 'no responses yet';

  let aiInsights = '';

  if (!genAI) {
    aiInsights = `This week you sourced ${sourcedJobsCount || 0} jobs, submitted ${applicationsSentCount || 0} applications, and sent ${outreachSentCount || 0} cold emails with a ${emailReplyRate}% reply rate. Average time to response: ${latencyLabel}. Ghosting rate: ${ghostingRate}%. Keep building momentum!`;
  } else {
    const prompt = `
You are a senior DevOps career strategist and executive coach.
Summarize the user's weekly job application & outreach metrics and provide 2-3 strategic insights.

Weekly Stats:
- Sourced DevOps/Cloud Jobs: ${sourcedJobsCount || 0}
- Applications Submitted: ${applicationsSentCount || 0}
- Recruiter Cold Emails Sent: ${outreachSentCount || 0}
- Cold Email Reply Rate: ${emailReplyRate}%
- Active Interviews: ${interviewsCount || 0}
- Offers Received This Week: ${offersCount || 0}
- Average Response Latency: ${latencyLabel}
- Ghosting Rate (>14d no response): ${ghostingRate}%

INSTRUCTIONS:
Write a concise 3-paragraph executive summary (150 words max).
Highlight patterns (e.g. strong traction on Kubernetes/DevSecOps roles, funnel velocity recommendations).
`;

    try {
      aiInsights = (await generateText(prompt)).trim();
    } catch (err: any) {
      console.error('⚠️ Gemini Metrics digest error:', err.message);
      aiInsights = `Sourced ${sourcedJobsCount || 0} jobs and submitted ${applicationsSentCount || 0} applications this week with ${interviewsCount || 0} active interviews.`;
    }
  }

  // Upsert metrics into Supabase metrics table
  const { error: metricsError } = await supabase.from('metrics').upsert(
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

  if (metricsError) {
    console.error('⚠️ Could not persist weekly metrics:', metricsError.message);
  }

  return {
    weekStart: weekStart.toISOString().split('T')[0],
    weekEnd: now.toISOString().split('T')[0],
    sourcedJobsCount: sourcedJobsCount || 0,
    applicationsSentCount: applicationsSentCount || 0,
    responsesReceivedCount: responsesReceivedCount || 0,
    interviewsCount: interviewsCount || 0,
    offersCount: offersCount || 0,
    outreachSentCount: outreachSentCount || 0,
    emailReplyRate,
    dmReplyRate,
    acceptanceRate,
    avgResponseDays,
    ghostingRate,
    aiInsightsSummary: aiInsights
  };
}
