import { supabase } from '../lib/supabase';
import { generateText, parseJsonResponse } from '../lib/gemini';
import { getBaseProfile, requireAi, requireResumeText } from './aiTailor';

export interface StarStory {
  situation: string;
  task: string;
  action: string;
  result: string;
}

export interface InterviewPrepResult {
  role_title: string;
  company: string;
  star_stories: StarStory[];
  technical_questions: string[];
}

/**
 * Generates STAR Method Interview Stories & Technical Preparation Guide.
 */
export async function generateInterviewPrep(jobId: string): Promise<InterviewPrepResult> {
  const { data: job, error } = await supabase.from('jobs').select('*').eq('id', jobId).single();
  if (error || !job) {
    throw new Error(`Job ${jobId} not found.`);
  }

  const userProfile = await getBaseProfile();
  const rawProfile = requireResumeText(userProfile);
  requireAi('Interview prep');

  const prompt = `
You are an executive DevOps Interview Coach.
Generate a structured STAR (Situation, Task, Action, Result) interview preparation guide tailored specifically for this candidate applying to this role.
Build every story ONLY from experience present in the Candidate Profile. Do NOT invent employers, projects, tools, or numbers.

Target Role: ${job.title}
Target Company: ${job.company}
Tech Stack Required: ${job.tech_stack_tags ? job.tech_stack_tags.join(', ') : 'DevOps, Kubernetes, Cloud'}
Job Description:
${job.description || job.title}

Candidate Profile:
${rawProfile}

Respond ONLY with valid JSON matching:
{
  "role_title": "${job.title}",
  "company": "${job.company}",
  "star_stories": [
    {
      "situation": "Context & problem from the candidate's real past work",
      "task": "Target objective",
      "action": "Tools & implementation steps the candidate actually used",
      "result": "Outcome as stated in the profile; if no metric is given, describe the qualitative result and add '(add your own metric)'"
    }
  ],
  "technical_questions": [
    "3 specific high-probability technical interview questions for this role"
  ]
}
`;

  try {
    const text = await generateText(prompt, true);
    const parsed = parseJsonResponse<InterviewPrepResult>(text);

    return {
      role_title: job.title,
      company: job.company,
      star_stories: Array.isArray(parsed.star_stories)
        ? parsed.star_stories.map((story) => ({
            situation: String(story?.situation || ''),
            task: String(story?.task || ''),
            action: String(story?.action || ''),
            result: String(story?.result || '')
          }))
        : [],
      technical_questions: Array.isArray(parsed.technical_questions)
        ? parsed.technical_questions.map(String)
        : []
    };
  } catch (err: any) {
    console.error('⚠️ Interview prep generation error:', err.message);
    throw err;
  }
}
