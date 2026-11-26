import { Resend } from 'resend';
import { supabase } from '../lib/supabase';
import { genAI, generateText, parseJsonResponse } from '../lib/gemini';
import { EmailOutreach } from '../types/database';
import { getBaseProfile } from './aiTailor';

const resendApiKey = process.env.RESEND_API_KEY || '';
const resend = resendApiKey ? new Resend(resendApiKey) : null;

const DAILY_SEND_CAP = Number(process.env.OUTREACH_DAILY_CAP || 15);
const SEND_BATCH_SIZE = Number(process.env.OUTREACH_BATCH_SIZE || 10);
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

  const candidateName = userProfile?.full_name || 'DevOps Engineer';
  const company = job?.company || contact?.company || 'Target Company';
  const jobTitle = job?.title || 'DevOps Engineer';

  if (!genAI) {
    // Fallback template if Gemini key is absent
    const fallbackSubjects: Record<number, string> = {
      1: `${jobTitle} Role @ ${company} - DevOps & Cloud Infrastructure Experience`,
      2: `Quick Follow-up regarding ${jobTitle} role @ ${company}`,
      3: `Cloud Security Architecture Project - ${jobTitle} @ ${company}`,
      4: `Final check-in: ${jobTitle} position`
    };

    const fallbackBodies: Record<number, string> = {
      1: `Hi ${contact?.name || 'there'},\n\nI noticed ${company} is hiring a ${jobTitle}. I'm a DevOps & Cloud Engineer specializing in Kubernetes, Terraform, and automated CI/CD pipelines.\n\nRecently, I built containerized cloud infrastructure that reduced deployment times by 40%. Given ${company}'s focus on cloud scale, I'd love to connect.\n\nBest regards,\n${candidateName}`,
      2: `Hi ${contact?.name || 'there'},\n\nFollowing up on my previous message regarding the ${jobTitle} role. I'd welcome a brief 10-minute chat to discuss how I can support ${company}'s cloud goals.\n\nBest,\n${candidateName}`,
      3: `Hi ${contact?.name || 'there'},\n\nThought you might find this interesting: I recently published a DevSecOps automated vulnerability scanning template for Kubernetes workloads. Would love to share how this applies to ${company}.\n\nBest,\n${candidateName}`,
      4: `Hi ${contact?.name || 'there'},\n\nI understand you're busy! This is my final check-in. If you ever need a DevOps / Cloud Specialist at ${company}, feel free to keep my details handy.\n\nBest,\n${candidateName}`
    };

    return {
      subject: fallbackSubjects[sequenceStage] || fallbackSubjects[1],
      body: fallbackBodies[sequenceStage] || fallbackBodies[1]
    };
  }

  const prompt = `
You are drafting a concise, highly personalized cold email for a job application outreach sequence.

Sequence Stage: ${sequenceStage} (1=Initial outreach, 2=Short reminder, 3=Value-add project link, 4=Breakup email)
Candidate Name: ${candidateName}
Target Role: ${jobTitle}
Target Company: ${company}
Contact Name: ${contact?.name || 'Hiring Manager'}
Tech Stack Required: ${job?.tech_stack_tags ? job.tech_stack_tags.join(', ') : 'DevOps, Kubernetes, Cloud'}

CONSTRAINTS:
- Maximum 120 words.
- Natural, professional, human tone (NOT spammy or robotic).
- Do NOT exaggerate or invent fake experience.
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
      subject: String(parsed.subject || `${jobTitle} Role @ ${company}`),
      body: String(parsed.body || '')
    };
  } catch (error: any) {
    console.error('⚠️ AI Email Draft error:', error.message);
    return {
      subject: `${jobTitle} Role @ ${company}`,
      body: `Hi ${contact?.name || 'there'},\n\nI'm reaching out regarding the ${jobTitle} position at ${company}. I have hands-on experience in Kubernetes, Terraform, and cloud infrastructure.\n\nBest regards,\n${candidateName}`
    };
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

  if (['cancelled', 'replied', 'sent', 'bounced'].includes(outreach.status)) {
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
      throw new Error(sendError.message || 'Resend rejected the message');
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
    console.error('⚠️ Resend email send error:', err.message);
    await supabase.from('email_outreach').update({ status: 'bounced' }).eq('id', outreachId);
    return false;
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
export async function processScheduledOutreach(): Promise<{ sent: number; failed: number; skipped: number }> {
  const startOfDay = new Date();
  startOfDay.setUTCHours(0, 0, 0, 0);

  const { count: sentToday } = await supabase
    .from('email_outreach')
    .select('*', { count: 'exact', head: true })
    .eq('status', 'sent')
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
      // sendOutreachEmail skips records that are no longer scheduled.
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
