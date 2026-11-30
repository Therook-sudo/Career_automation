import { supabase } from '../lib/supabase';
import { generateText } from '../lib/gemini';
import { getBaseProfile, requireAi, requireResumeText } from './aiTailor';

/**
 * AI Statement of Purpose (SOP) Generator for MSc University Applications.
 */
export async function generateSopForProgramme(programmeId: string): Promise<string> {
  const { data: programme, error } = await supabase
    .from('programmes')
    .select('*')
    .eq('id', programmeId)
    .single();
  if (error || !programme) {
    throw new Error(`Programme with ID ${programmeId} not found.`);
  }

  const userProfile = await getBaseProfile();
  const rawProfile = requireResumeText(userProfile);
  requireAi('SOP generation');
  const candidateName = userProfile?.full_name || 'Candidate';
  const sampleStyle = userProfile?.parsed_json?.sop_sample || '';

  const prompt = `
You are an expert academic advisor writing an authentic, publication-grade Statement of Purpose (SOP) for an elite European Masters degree application.

Applicant Name: ${candidateName}
Target Programme: ${programme.name}
Target University: ${programme.university} (${programme.country})
Degree & Field: ${programme.degree_level} in ${programme.field}
Funding Focus: ${programme.is_fully_funded ? 'Erasmus Mundus / Fully Funded Scholarship' : 'Merit Scholarship'}

Candidate Background:
${rawProfile}
${sampleStyle ? `
CANDIDATE'S PREFERRED WRITING VOICE & SAMPLE STYLE GUIDE:
Critically adopt the narrative cadence, emotional resonance, paragraph transitions, and structure demonstrated in the candidate's sample below:
"""
${sampleStyle}
"""
` : ''}

SOP STRUCTURE & GUIDELINES:
1. Introduction: Compelling hook expressing profound interest in ${programme.name} at ${programme.university}.
2. Academic Background: Connect the candidate's academic record (as stated in the background) to academic readiness.
3. Industry & Systems Engineering: Detail the practical engineering accomplishments stated in the background.
4. Why this Specific Programme: Mention specific coursework, labs, and research focus in ${programme.field}.
5. Long-term Vision: Articulate how this MSc supports leading resilient infrastructure and contributing back to the global tech ecosystem.
6. Tone: Intellectual, ambitious, grounded, polished academic tone (~600 - 800 words).

GROUNDING RULE: Use ONLY facts present in the Candidate Background (and the style sample, if given). Do NOT invent grades, honours, theses, employers, projects, publications, or metrics. If a section has no supporting facts, keep it brief rather than filling it in.

Write the complete Statement of Purpose below:
`;

  try {
    const sopText = (await generateText(prompt)).trim();
    await saveSopDraft(programmeId, sopText);
    return sopText;
  } catch (err: any) {
    console.error('⚠️ Gemini SOP Generator error:', err.message);
    throw err;
  }
}

/**
 * Saves SOP draft to scholarship_applications record.
 */
async function saveSopDraft(programmeId: string, sopText: string): Promise<void> {
  const { data: existing } = await supabase
    .from('scholarship_applications')
    .select('id')
    .eq('programme_id', programmeId)
    .maybeSingle();

  if (existing) {
    await supabase
      .from('scholarship_applications')
      .update({ sop_draft: sopText })
      .eq('id', existing.id);
  } else {
    await supabase.from('scholarship_applications').insert({
      programme_id: programmeId,
      status: 'planning',
      sop_draft: sopText,
      date_started: new Date().toISOString()
    });
  }
}
