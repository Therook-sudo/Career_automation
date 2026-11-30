import { Resend } from 'resend';
import { supabase } from '../lib/supabase';
import { genAI, generateText, parseJsonResponse } from '../lib/gemini';
import { EmailOutreach } from '../types/database';
import { getBaseProfile } from './aiTailor';

const resendApiKey = process.env.RESEND_API_KEY || '';
const resend = resendApiKey ? new Resend(resendApiKey) : null;

const DAILY_SEND_CAP = Number(process.env.OUTREACH_DAILY_CAP || 15);
const SEND_BATCH_SIZE = Number(process.env.OUTREACH_BATCH_SIZE || 10);
const MAX_SEND_ATTEMPTS = Number(process.env.OUTREACH_MAX_ATTEMPTS || 5);
const RETRY_BASE_MINUTES = 15;
const FOLLOW_UP_DELAY_DAYS: Record<number, number | null> = {
  1: 2, // Day 2: reminder
  2: 3, // Day 5: value-add
  3: 5, // Day 10: breakup
  4: null
};

export interface DraftEmailResult {
  subject: string;
  body: string;
}

interface ScheduledOutreachRow extends EmailOutreach {
  contacts?: {
    id: string;
    name: string;
    email: string | null;
    company: string | null;
  } | null;
}

function isValidEmail(email: string | null | undefined): email is string {
  return Boolean(email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email));
}

interface FallbackDraftInput {
  contactName?: string | null;
  company: string;
  jobTitle: string;
  candidateName: string;
  headline?: string | null;
}

/**
 * Plain template used when Gemini is unavailable or fails. It makes no claims
 * about the candidate beyond the stored headline: these emails go to real people.
 */
function fallbackDraft(sequenceStage: number, input: FallbackDraftInput): DraftEmailResult {
  const greeting = `Hi ${input.contactName || 'there'},`;
  const intro = input.headline ? ` I work as a ${input.headline}, and` : '';
  const subjects: Record<number, string> = {
    1: `${input.jobTitle} role at ${input.company}`,
    2: `Following up: ${input.jobTitle} at ${input.company}`,
    3: `Checking in: ${input.jobTitle} at ${input.company}`,
    4: `Final note: ${input.jobTitle} at ${input.company}`
  };
  const bodies: Record<number, string> = {
    1: `${greeting}\n\nI saw that ${input.company} is hiring for the ${input.jobTitle} role.${intro} I'd welcome a short conversation about the position and the team.\n\nBest regards,\n${input.candidateName}`,
    2: `${greeting}\n\nFollowing up on my earlier note about the ${input.jobTitle} role. Would a brief 10-minute call in the next week or two work for you?\n\nBest,\n${input.candidateName}`,
    3: `${greeting}\n\nI'm still very interested in the ${input.jobTitle} role at ${input.company} and happy to share more about my background if useful.\n\nBest,\n${input.candidateName}`,
    4: `${greeting}\n\nI understand you're busy, so this is my last note. If the ${input.jobTitle} role or a similar one opens up, I'd be glad to talk.\n\nBest,\n${input.candidateName}`
  };
  return {
    subject: subjects[sequenceStage] || subjects[1],
    body: bodies[sequenceStage] || bodies[1]
  };
}

/**
 * Generates personalized cold email draft using Gemini AI.
 */
export async function draftPersonalizedEmail(
  jobId: string,
  contactId: string,
  sequenceStage: number = 1
): Promise<DraftEmailResult> {
  const { data: job } = await supabase.from('jobs').select('*').eq('id', jobId).single();
  const { data: contact } = await supabase.from('contacts').select('*').eq('id', contactId).single();
  const userProfile = await getBaseProfile();

  const candidateName = userProfile?.full_name || 'Candidate';
  const company = job?.company || contact?.company || 'Target Company';
  const jobTitle = job?.title || 'DevOps Engineer';
  const fallbackInput: FallbackDraftInput = {
    contactName: contact?.name,
    company,
    jobTitle,
    candidateName,
    headline: userProfile?.headline
  };
  const profileText =
    (userProfile?.raw_resume_text || userProfile?.headline || '').slice(0, 4000) ||
    'No profile stored: do not mention any specific experience.';

  if (!genAI) {
    return fallbackDraft(sequenceStage, fallbackInput);
  }

  const prompt = `
You are drafting a concise, highly personalized cold email for a job application outreach sequence.

Sequence Stage: ${sequenceStage} (1=Initial outreach, 2=Short reminder, 3=Value-add project link, 4=Breakup email)
Candidate Name: ${candidateName}
Target Role: ${jobTitle}
Target Company: ${company}
Contact Name: ${contact?.name || 'Hiring Manager'}
Tech Stack Required: ${job?.tech_stack_tags ? job.tech_stack_tags.join(', ') : 'DevOps, Kubernetes, Cloud'}

Candidate Profile (the ONLY source of facts about the candidate):
${profileText}

CONSTRAINTS:
- Maximum 120 words.
- Natural, professional, human tone (NOT spammy or robotic).
- Only mention experience, projects, tools, or numbers that appear in the Candidate Profile. Never invent links, publications, or metrics.
- For the value-add stage, reference something real from the profile or the role; if there is nothing suitable, write a short polite check-in instead.
- Include a direct call to action.

Respond ONLY with valid JSON matching:
{
  "subject": "Email Subject Line",
  "body": "Email Body Text"
}
`;

  try {
    const text = await generateText(prompt, true);
    const parsed = parseJsonResponse<DraftEmailResult>(text);
    return {
      subject: String(parsed.subject || `${jobTitle} role at ${company}`),
      body: String(parsed.body || '') || fallbackDraft(sequenceStage, fallbackInput).body
    };
  } catch (error: any) {
    console.error('⚠️ AI Email Draft error:', error.message);
    return fallbackDraft(sequenceStage, fallbackInput);
  }
}

/**
 * Creates and schedules an email outreach sequence entry in Supabase.
 */
export async function scheduleOutreachEmail(
  jobId: string,
  contactId: string,
  sequenceStage: number = 1,
  delayDays: number = 0
): Promise<EmailOutreach> {
  // Idempotency guard: running /outreach twice (or a follow-up scheduler retry)
  // must not enqueue duplicate messages for the same job/contact/stage.
  const { data: existing } = await supabase
    .from('email_outreach')
    .select('*')
    .eq('job_id', jobId)
    .eq('contact_id', contactId)
    .eq('follow_up_sequence_id', sequenceStage)
    .in('status', ['scheduled', 'sent', 'replied'])
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (existing) {
    return existing as EmailOutreach;
  }

  const draft = await draftPersonalizedEmail(jobId, contactId, sequenceStage);
  const sendAtDate = new Date();
  sendAtDate.setDate(sendAtDate.getDate() + delayDays);

  const { data, error } = await supabase
    .from('email_outreach')
    .insert({
      job_id: jobId,
      contact_id: contactId,
      channel: 'email',
      subject: draft.subject,
      body: draft.body,
      status: 'scheduled',
      send_at: sendAtDate.toISOString(),
      follow_up_sequence_id: sequenceStage
    })
    .select()
    .single();

  if (error || !data) {
    throw new Error(`Failed to schedule outreach email: ${error?.message || 'unknown database error'}`);
  }

  return data as EmailOutreach;
}

/**
 * Sends a scheduled email via Resend API.
 */
export async function sendOutreachEmail(outreachId: string): Promise<boolean> {
  const { data: outreach, error } = await supabase
    .from('email_outreach')
    .select('*, contacts(*)')
    .eq('id', outreachId)
    .single();

  if (error || !outreach) {
    console.error('Outreach record not found:', outreachId);
    return false;
  }

  if (outreach.status !== 'scheduled') {
    console.log(`Skipping send for outreach ${outreachId} because status is ${outreach.status}`);
    return false;
  }

  const senderEmail = process.env.OUTREACH_SENDER_EMAIL || 'onboarding@resend.dev';
  const recipientEmail = outreach.contacts?.email;

  if (!isValidEmail(recipientEmail)) {
    console.warn(`⚠️ Outreach ${outreachId} has no valid recipient email; marking as bounced.`);
    await supabase.from('email_outreach').update({ status: 'bounced' }).eq('id', outreachId);
    return false;
  }

  if (!resend) {
    if (process.env.NODE_ENV === 'production') {
      console.error('⚠️ RESEND_API_KEY missing in production. Email was not sent.');
      return false;
    }

    console.warn(`⚠️ RESEND_API_KEY missing. Simulating email send to ${recipientEmail}`);
    await supabase
      .from('email_outreach')
      .update({ status: 'sent', sent_at: new Date().toISOString() })
      .eq('id', outreachId);
    return true;
  }

  try {
    const { data, error: sendError } = await resend.emails.send({
      from: senderEmail,
      to: recipientEmail,
      subject: outreach.subject || 'DevOps Role Inquiry',
      text: outreach.body
    });

    if (sendError) {
      throw new Error(`${sendError.name || 'resend_error'}: ${sendError.message || 'Resend rejected the message'}`);
    }

    await supabase
      .from('email_outreach')
      .update({
        status: 'sent',
        sent_at: new Date().toISOString(),
        provider_message_id: data?.id || null
      })
      .eq('id', outreachId);

    console.log(`✅ Email sent via Resend to ${recipientEmail}`);
    return true;
  } catch (err: any) {
    // A failed API call (bad key, quota, rate limit, network) is not a bounce:
    // real bounces arrive through the webhook. Keep the message scheduled and
    // retry with backoff, giving up only after MAX_SEND_ATTEMPTS.
    await recordSendFailure(outreachId, Number(outreach.send_attempts || 0), String(err.message || err));
    return false;
  }
}

async function recordSendFailure(outreachId: string, previousAttempts: number, message: string): Promise<void> {
  const attempts = previousAttempts + 1;
  console.error(`⚠️ Resend send error (attempt ${attempts}/${MAX_SEND_ATTEMPTS}) for ${outreachId}:`, message);

  if (attempts >= MAX_SEND_ATTEMPTS) {
    await supabase.from('email_outreach').update({ status: 'failed' }).eq('id', outreachId);
  } else {
    const retryAt = new Date(Date.now() + RETRY_BASE_MINUTES * 60_000 * 2 ** (attempts - 1));
    await supabase.from('email_outreach').update({ send_at: retryAt.toISOString() }).eq('id', outreachId);
  }

  // Separate update so a database without migration 002 still gets the
  // backoff above (send_attempts and last_error are added by that migration).
  const { error } = await supabase
    .from('email_outreach')
    .update({ send_attempts: attempts, last_error: message.slice(0, 500) })
    .eq('id', outreachId);
  if (error) {
    console.warn('⚠️ Could not record send attempt (run supabase/migrations/002_bugfixes.sql):', error.message);
  }
}

/**
 * Schedules the next stage in the sequence after a successful send. Called by
 * the background dispatcher, not by the Telegram command.
 */
async function scheduleNextFollowUp(outreach: ScheduledOutreachRow): Promise<void> {
  const currentStage = Number(outreach.follow_up_sequence_id || 1);
  const delayDays = FOLLOW_UP_DELAY_DAYS[currentStage];
  if (!outreach.job_id || !outreach.contact_id || delayDays === null || delayDays === undefined) {
    return;
  }

  const nextStage = currentStage + 1;

  const { data: existing } = await supabase
    .from('email_outreach')
    .select('id')
    .eq('job_id', outreach.job_id)
    .eq('contact_id', outreach.contact_id)
    .eq('follow_up_sequence_id', nextStage)
    .limit(1)
    .maybeSingle();

  if (existing) return;

  try {
    await scheduleOutreachEmail(outreach.job_id, outreach.contact_id, nextStage, delayDays);
    console.log(`📅 Scheduled follow-up stage ${nextStage} in ${delayDays} day(s).`);
  } catch (err: any) {
    console.error(`⚠️ Could not schedule follow-up stage ${nextStage}:`, err.message);
  }
}

/**
 * Background dispatcher: sends all due emails up to the daily cap, then queues
 * the next follow-up for each successful send.
 */
let dispatcherRunning = false;

export async function processScheduledOutreach(): Promise<{ sent: number; failed: number; skipped: number }> {
  // setInterval does not wait for the previous run; a slow run (AI drafting
  // follow-ups) must not overlap the next one and double-send.
  if (dispatcherRunning) {
    return { sent: 0, failed: 0, skipped: 0 };
  }
  dispatcherRunning = true;
  try {
    return await dispatchDueOutreach();
  } finally {
    dispatcherRunning = false;
  }
}

async function dispatchDueOutreach(): Promise<{ sent: number; failed: number; skipped: number }> {
  const startOfDay = new Date();
  startOfDay.setUTCHours(0, 0, 0, 0);

  // Counted by sent_at, not status: a message sent today that was later marked
  // replied/bounced still used up today's quota.
  const { count: sentToday } = await supabase
    .from('email_outreach')
    .select('*', { count: 'exact', head: true })
    .not('sent_at', 'is', null)
    .gte('sent_at', startOfDay.toISOString());

  const remainingToday = Math.max(0, DAILY_SEND_CAP - (sentToday || 0));
  if (remainingToday === 0) {
    return { sent: 0, failed: 0, skipped: 0 };
  }

  const { data: due, error } = await supabase
    .from('email_outreach')
    .select('*, contacts(id, name, email, company)')
    .eq('status', 'scheduled')
    .eq('channel', 'email')
    .lte('send_at', new Date().toISOString())
    .order('send_at', { ascending: true })
    .limit(Math.min(SEND_BATCH_SIZE, remainingToday));

  if (error) {
    console.error('⚠️ Could not query scheduled outreach:', error.message);
    return { sent: 0, failed: 0, skipped: 0 };
  }

  let sent = 0;
  let failed = 0;
  let skipped = 0;

  for (const row of (due || []) as ScheduledOutreachRow[]) {
    if (!isValidEmail(row.contacts?.email)) {
      await supabase.from('email_outreach').update({ status: 'bounced' }).eq('id', row.id);
      failed++;
      continue;
    }

    const ok = await sendOutreachEmail(row.id);
    if (!ok) {
      // Either the record is no longer scheduled, or the send failed and was
      // rescheduled with backoff.
      skipped++;
      continue;
    }

    sent++;
    await scheduleNextFollowUp(row);
  }

  if (sent > 0) {
    console.log(`✅ Outreach dispatcher sent ${sent} email(s).`);
  }

  return { sent, failed, skipped };
}

/**
 * Returns scheduled outreach records for the /outreach_pending command.
 */
export async function listPendingOutreach(limit = 10): Promise<ScheduledOutreachRow[]> {
  const { data, error } = await supabase
    .from('email_outreach')
    .select('*, contacts(id, name, email, company), jobs(title, company)')
    .eq('status', 'scheduled')
    .order('send_at', { ascending: true })
    .limit(limit);

  if (error) {
    console.error('⚠️ Could not list pending outreach:', error.message);
    return [];
  }

  return (data || []) as ScheduledOutreachRow[];
}

/**
 * Auto-cancels remaining scheduled follow-up sequence steps when a recipient reply is detected.
 */
export async function cancelSequenceOnReply(contactId: string): Promise<number> {
  const { data, error } = await supabase
    .from('email_outreach')
    .update({ status: 'cancelled' })
    .eq('contact_id', contactId)
    .eq('status', 'scheduled')
    .select();

  if (error) {
    console.error('Error canceling sequence on reply:', error);
    return 0;
  }

  console.log(`🛑 Auto-cancelled ${data?.length || 0} pending follow-up emails for contact ${contactId}`);
  return data?.length || 0;
}
