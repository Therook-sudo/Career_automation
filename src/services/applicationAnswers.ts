import { supabase } from '../lib/supabase';
import { generateText } from '../lib/gemini';
import { getBaseProfile, requireAi, requireResumeText } from './aiTailor';

/**
 * Generates custom answers for job portal form questions (e.g. "Why this company?", "Salary expectations", etc.)
 */
export async function generatePortalAnswer(jobId: string, questionText: string): Promise<string> {
  const { data: job } = await supabase.from('jobs').select('*').eq('id', jobId).single();
  const company = job?.company || 'Target Company';
  const role = job?.title || 'DevOps Engineer';

  const userProfile = await getBaseProfile();
  const candidateName = userProfile?.full_name || 'Candidate';
  const rawProfile = requireResumeText(userProfile);
  requireAi('Portal answers');

  const prompt = `
You are an executive career advisor helping a candidate answer a job portal application question.

Candidate Name: ${candidateName}
Target Role: ${role}
Target Company: ${company}
Tech Stack Required: ${job?.tech_stack_tags ? job.tech_stack_tags.join(', ') : 'DevOps'}

Question to Answer: "${questionText}"

Candidate Profile & Experience:
${rawProfile}

CONSTRAINTS:
- Keep the response between 60 to 120 words.
- Natural, confident, professional tone.
- Do NOT invent companies, projects, metrics, or credentials. Only use facts from the Candidate Profile.
- Directly answer the question while highlighting candidate's DevOps/Cloud strengths.

Write the answer text below:
`;

  const response = await generateText(prompt);
  return response.trim();
}
