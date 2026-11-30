import { supabase } from '../lib/supabase';
import { genAI, generateText, parseJsonResponse } from '../lib/gemini';
import { getBaseProfile } from './aiTailor';

export interface JobEvaluationResult {
  match_score: number; // 1 to 5
  matched_skills: string[];
  skill_gaps: string[];
  red_flags: string[];
  fit_summary: string;
}

const EVALUATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function clampScore(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 3;
  return Math.min(5, Math.max(1, Math.round(parsed)));
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)).filter(Boolean) : [];
}

/**
 * Persists an evaluation so the dashboard, n8n export, and later bot calls can
 * read the score without paying for another Gemini request.
 */
async function persistEvaluation(jobId: string, result: JobEvaluationResult): Promise<void> {
  const { error } = await supabase
    .from('jobs')
    .update({
      match_score: result.match_score,
      matched_skills: result.matched_skills,
      skill_gaps: result.skill_gaps,
      red_flags: result.red_flags,
      fit_summary: result.fit_summary,
      evaluated_at: new Date().toISOString()
    })
    .eq('id', jobId);

  if (error) {
    console.error(`⚠️ Could not persist evaluation for job ${jobId}:`, error.message);
  }
}

/**
 * Evaluates a job posting against the candidate base profile to produce a
 * 1-5 star score and skill gap matrix. Cached for seven days unless forced.
 */
export async function evaluateJobFit(jobId: string, force = false): Promise<JobEvaluationResult> {
  const { data: job, error } = await supabase.from('jobs').select('*').eq('id', jobId).single();
  if (error || !job) {
    throw new Error(`Job ${jobId} not found.`);
  }

  if (!force && job.match_score && job.evaluated_at) {
    const age = Date.now() - new Date(job.evaluated_at).getTime();
    if (Number.isFinite(age) && age >= 0 && age < EVALUATION_TTL_MS) {
      return {
        match_score: clampScore(job.match_score),
        matched_skills: asStringArray(job.matched_skills),
        skill_gaps: asStringArray(job.skill_gaps),
        red_flags: asStringArray(job.red_flags),
        fit_summary: job.fit_summary || ''
      };
    }
  }

  const userProfile = await getBaseProfile();
  const candidateSkills = asStringArray(userProfile?.skills).length
    ? asStringArray(userProfile?.skills)
    : ['Kubernetes', 'Docker', 'Terraform', 'AWS', 'GCP', 'Node.js', 'CI/CD', 'Python'];
  const rawProfile = userProfile?.raw_resume_text || candidateSkills.join(', ');

  if (!genAI) {
    // Deterministic fallback: compare stored tags against known candidate skills.
    const requiredTags = asStringArray(job.tech_stack_tags);
    const matched = requiredTags.filter((tag) =>
      candidateSkills.some((skill) => skill.toLowerCase() === tag.toLowerCase())
    );
    const gaps = requiredTags.filter((tag) => !matched.includes(tag));
    const score = requiredTags.length
      ? Math.min(5, Math.max(1, Math.round((matched.length / requiredTags.length) * 5)))
      : 3;

    const result: JobEvaluationResult = {
      match_score: score,
      matched_skills: matched.length ? matched : candidateSkills.slice(0, 3),
      skill_gaps: gaps,
      red_flags: [],
      fit_summary: 'Rule-based fallback: scored from stored tech tags because GEMINI_API_KEY is not configured.'
    };

    await persistEvaluation(job.id, result);
    return result;
  }

  const prompt = `
You are an expert DevOps career evaluator.
Score this job listing from 1 to 5 Stars based on candidate fit, and identify matched skills, skill gaps, and any potential red flags.

Job Title: ${job.title}
Company: ${job.company}
Tech Stack Tags: ${job.tech_stack_tags ? job.tech_stack_tags.join(', ') : 'DevOps'}
Job Description:
${job.description || job.title}

Candidate Profile:
${rawProfile}

Respond ONLY with a valid JSON object matching:
{
  "match_score": 4,
  "matched_skills": ["Kubernetes", "AWS", "Terraform"],
  "skill_gaps": ["ArgoCD", "Pulumi"],
  "red_flags": ["Vague requirements", "On-call 24/7"],
  "fit_summary": "Short 1-sentence summary of why this candidate fits or has gaps."
}
`;

  try {
    const text = await generateText(prompt, true);
    const parsed = parseJsonResponse<Partial<JobEvaluationResult>>(text);
    const result: JobEvaluationResult = {
      match_score: clampScore(parsed.match_score),
      matched_skills: asStringArray(parsed.matched_skills),
      skill_gaps: asStringArray(parsed.skill_gaps),
      red_flags: asStringArray(parsed.red_flags),
      fit_summary: typeof parsed.fit_summary === 'string' ? parsed.fit_summary : ''
    };

    await persistEvaluation(job.id, result);
    return result;
  } catch (err: any) {
    console.error('⚠️ Job evaluation error:', err.message);
    // Deliberately NOT persisted: caching a placeholder would show a fake 3/5
    // on the dashboard and Sheet for a week. The next call retries the AI.
    return {
      match_score: 3,
      matched_skills: asStringArray(job.tech_stack_tags).slice(0, 4),
      skill_gaps: [],
      red_flags: ['AI evaluation failed — score is a neutral placeholder.'],
      fit_summary: 'AI scoring failed; this is a placeholder, not a real score. Try /jobs rescore later.'
    };
  }
}
