import { supabase } from '../lib/supabase';
import { genAI, generateText, parseJsonResponse } from '../lib/gemini';
import { getBaseProfile } from './aiTailor';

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
  const rawProfile =
    userProfile?.raw_resume_text ||
    'DevOps & Cloud Engineer experienced in Kubernetes, Docker, Terraform, AWS, and CI/CD.';

  if (!genAI) {
    // Fallback STAR stories
    return {
      role_title: job.title,
      company: job.company,
      star_stories: [
        {
          situation: `High deployment downtime and manual infrastructure provisioning at scale.`,
          task: `Automate cloud infrastructure and reduce deployment pipeline failures for ${job.company}.`,
          action: `Designed Terraform IaC modules and built automated GitHub Actions / GitLab CI/CD containerized pipelines with Kubernetes.`,
          result: `Reduced deployment time by 45% and eliminated 90% of manual deployment errors.`
        },
        {
          situation: `Unidentified security vulnerabilities in Docker images reaching production.`,
          task: `Enforce DevSecOps vulnerability scanning across microservice containers.`,
          action: `Integrated Trivy / Aqua Security automated image scanning into active CI/CD loops with automated threshold blockers.`,
          result: `Achieved 100% vulnerability compliance prior to staging releases.`
        }
      ],
      technical_questions: [
        `How do you handle zero-downtime rolling updates in Kubernetes?`,
        `Describe your approach to state management in Terraform when working in a team.`,
        `How do you secure containerized microservices and manage secrets in AWS/GCP?`
      ]
    };
  }

  const prompt = `
You are an executive DevOps Interview Coach.
Generate a structured STAR (Situation, Task, Action, Result) interview preparation guide tailored specifically for this candidate applying to this role.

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
      "situation": "Context & problem faced in past DevOps work",
      "task": "Target objective",
      "action": "Cloud tools & implementation steps taken",
      "result": "Quantifiable outcome (e.g. 40% speedup, 99.9% uptime)"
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
