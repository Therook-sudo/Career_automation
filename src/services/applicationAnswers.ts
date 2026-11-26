import { supabase } from '../lib/supabase';
import { genAI, generateText } from '../lib/gemini';
import { getBaseProfile } from './aiTailor';

/**
 * Generates custom answers for job portal form questions (e.g. "Why this company?", "Salary expectations", etc.)
 */
export async function generatePortalAnswer(jobId: string, questionText: string): Promise<string> {
  const { data: job } = await supabase.from('jobs').select('*').eq('id', jobId).single();
  const company = job?.company || 'Target Company';
  const role = job?.title || 'DevOps Engineer';

  const userProfile = await getBaseProfile();
  const candidateName = userProfile?.full_name || 'Candidate';
  const rawProfile =
    userProfile?.raw_resume_text ||
    'DevOps Engineer experienced in Kubernetes, Docker, Terraform, AWS, GCP, and CI/CD.';

  if (!genAI) {
    return `I am excited to apply for the ${role} position at ${company}. My hands-on experience in Kubernetes, Terraform, and cloud infrastructure aligns directly with ${company}'s technical focus on scale and resilience. I welcome the opportunity to bring my DevOps background to your team.`;
  }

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
- Do NOT invent fake companies or false credentials.
- Directly answer the question while highlighting candidate's DevOps/Cloud strengths.

Write the answer text below:
`;

  try {
    const response = await generateText(prompt);
    return response.trim();
  } catch (err: any) {
    console.error('⚠️ Application answer error:', err.message);
    return `I am enthusiastic about the ${role} role at ${company}. My technical background in Cloud Architecture, Kubernetes, and automated CI/CD enables me to add immediate value to your infrastructure team.`;
  }
}
