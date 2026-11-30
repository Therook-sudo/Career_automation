import { supabase } from '../lib/supabase';
import { genAI, generateText, parseJsonResponse } from '../lib/gemini';
import { UserProfile } from '../types/database';

export interface TailoredResumeResult {
  tailored_summary: string;
  tailored_keywords: string[];
  custom_bullets: string[];
}

/**
 * Retrieves the candidate's base profile from Supabase user_profile table.
 */
export async function getBaseProfile(): Promise<UserProfile | null> {
  const { data, error } = await supabase.from('user_profile').select('*').limit(1).maybeSingle();
  if (error || !data) {
    return null;
  }
  return data as UserProfile;
}

/**
 * Returns the stored CV text or throws. Every generator that writes about the
 * candidate is grounded in this text; without it the model would have to
 * invent experience, so we refuse instead of substituting a generic profile.
 */
export function requireResumeText(profile: UserProfile | null): string {
  const text = profile?.raw_resume_text?.trim();
  if (!text) {
    throw new Error('No base CV is stored yet. Send /resume update <your CV text> first.');
  }
  return text;
}

/**
 * Throws when Gemini is not configured. Used by generators that have no honest
 * non-AI fallback (a template would put words in the candidate's mouth).
 */
export function requireAi(feature: string): void {
  if (!genAI) {
    throw new Error(`${feature} needs GEMINI_API_KEY to be configured.`);
  }
}

/**
 * AI Resume Tailoring Service using Google Gemini Flash.
 */
export async function tailorResumeForJob(jobId: string): Promise<TailoredResumeResult | null> {
  // 1. Fetch Job Details
  const { data: job, error: jobError } = await supabase.from('jobs').select('*').eq('id', jobId).single();
  if (jobError || !job) {
    throw new Error(`Job with ID ${jobId} not found.`);
  }

  // 2. Fetch User Base Profile (required: tailoring only re-words real facts)
  const userProfile = await getBaseProfile();
  const rawProfileText = requireResumeText(userProfile);
  requireAi('Resume tailoring');

  // 3. Build Prompt for Gemini LLM
  const prompt = `
You are an expert DevOps, Cloud, and DevSecOps resume optimizer.
Your objective is to tailor the candidate's base experience for a specific job description.

STRICT GUARDRAIL: Do NOT fabricate, invent, or hallucinate companies, degrees, dates, metrics, or unearned certifications. You may ONLY re-word, re-prioritize, and highlight facts that appear in the Candidate Base Profile.

Candidate Base Profile:
${rawProfileText}

Target Job Title: ${job.title}
Target Company: ${job.company}
Target Job Description:
${job.description || job.title}
Tech Stack Required: ${job.tech_stack_tags ? job.tech_stack_tags.join(', ') : 'DevOps'}

Respond ONLY with a valid JSON object matching this exact schema:
{
  "tailored_summary": "3-sentence executive profile summary highlighting relevant DevOps/Cloud achievements for this job",
  "tailored_keywords": ["Array", "of", "top", "10", "matching", "keywords"],
  "custom_bullets": [
    "3 re-ordered and re-worded bullet points showcasing relevant experience matching JD"
  ]
}
`;

  try {
    const responseText = await generateText(prompt, true);
    const result = parseJsonResponse<TailoredResumeResult>(responseText);

    const normalized: TailoredResumeResult = {
      tailored_summary: String(result.tailored_summary || ''),
      tailored_keywords: Array.isArray(result.tailored_keywords)
        ? result.tailored_keywords.map(String)
        : [],
      custom_bullets: Array.isArray(result.custom_bullets) ? result.custom_bullets.map(String) : []
    };

    await saveTailoredApplication(job.id, normalized);
    return normalized;
  } catch (error: any) {
    console.error('⚠️ Gemini AI Tailoring error:', error.message);
    throw error;
  }
}

/**
 * Persists tailored application into job_applications table.
 *
 * A new record starts in 'planning' with no date_applied: tailoring a CV is
 * not submitting an application. /status <job_id> applied sets the date.
 */
async function saveTailoredApplication(jobId: string, result: TailoredResumeResult): Promise<void> {
  const { data: existing } = await supabase
    .from('job_applications')
    .select('id')
    .eq('job_id', jobId)
    .maybeSingle();

  if (existing) {
    await supabase
      .from('job_applications')
      .update({
        tailored_summary: result.tailored_summary,
        tailored_keywords: result.tailored_keywords,
        custom_bullets: result.custom_bullets
      })
      .eq('id', existing.id);
  } else {
    await supabase.from('job_applications').insert({
      job_id: jobId,
      status: 'planning',
      tailored_summary: result.tailored_summary,
      tailored_keywords: result.tailored_keywords,
      custom_bullets: result.custom_bullets,
      application_channel: 'portal'
    });
  }
}
