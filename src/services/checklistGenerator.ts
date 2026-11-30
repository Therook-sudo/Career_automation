import { supabase } from '../lib/supabase';
import { genAI, generateText, parseJsonResponse } from '../lib/gemini';
import { Task } from '../types/database';
import { getBaseProfile } from './aiTailor';

export interface ChecklistTask {
  description: string;
  bufferDaysBeforeDeadline: number;
  priority: 'low' | 'medium' | 'high' | 'urgent';
}

const VALID_PRIORITIES = new Set(['low', 'medium', 'high', 'urgent']);

function normalizePriority(value: unknown): ChecklistTask['priority'] {
  const priority = String(value || '').toLowerCase();
  return VALID_PRIORITIES.has(priority) ? (priority as ChecklistTask['priority']) : 'medium';
}

/**
 * AI Checklist & Requirement Parser for MSc Programmes & Scholarships.
 */
export interface ChecklistResult {
  tasks: Task[];
  /** false when open tasks already existed and were returned instead. */
  created: boolean;
  deadline: Date;
  /** true when no real deadline is stored and a 3-month horizon was used. */
  deadlineEstimated: boolean;
}

export async function generateScholarshipChecklist(programmeId: string): Promise<ChecklistResult> {
  const { data: programme, error } = await supabase
    .from('programmes')
    .select('*')
    .eq('id', programmeId)
    .single();
  if (error || !programme) {
    throw new Error(`Programme with ID ${programmeId} not found.`);
  }

  const userProfile = await getBaseProfile();

  // Create or get scholarship application record
  const { data: existingApp } = await supabase
    .from('scholarship_applications')
    .select('id')
    .eq('programme_id', programmeId)
    .maybeSingle();

  let scholApp = existingApp;
  if (!scholApp) {
    const { data: newApp, error: appError } = await supabase
      .from('scholarship_applications')
      .insert({
        programme_id: programmeId,
        status: 'planning',
        date_started: new Date().toISOString()
      })
      .select()
      .single();
    if (appError || !newApp) {
      throw new Error(`Could not create application record: ${appError?.message || 'unknown error'}`);
    }
    scholApp = newApp;
  }
  const applicationId: string = scholApp!.id;

  // Deadline priority: the programme's own deadline (set with /deadline), then
  // the linked scholarship's, then a three-month planning estimate.
  const { data: linkedScholarship } = await supabase
    .from('scholarships')
    .select('deadline')
    .eq('programme_id', programmeId)
    .not('deadline', 'is', null)
    .order('deadline', { ascending: true })
    .limit(1)
    .maybeSingle();

  const knownDeadline = programme.application_deadline || linkedScholarship?.deadline || null;
  const deadlineEstimated = !knownDeadline;
  const targetDeadline = knownDeadline ? new Date(knownDeadline) : new Date();
  if (deadlineEstimated) {
    targetDeadline.setMonth(targetDeadline.getMonth() + 3);
  }

  // Idempotency: running /checklist again returns the open tasks instead of
  // inserting a duplicate set.
  const { data: openTasks } = await supabase
    .from('tasks')
    .select('*')
    .eq('entity_type', 'scholarship')
    .eq('entity_id', applicationId)
    .in('status', ['pending', 'in_progress'])
    .order('due_date', { ascending: true });
  if (openTasks && openTasks.length > 0) {
    return { tasks: openTasks as Task[], created: false, deadline: targetDeadline, deadlineEstimated };
  }

  let tasksToCreate: ChecklistTask[] = [];

  if (!genAI) {
    // Fallback standard MSc application checklist
    tasksToCreate = [
      { description: `Draft & refine Statement of Purpose (SOP) for ${programme.name}`, bufferDaysBeforeDeadline: 45, priority: 'urgent' },
      { description: `Request Academic Recommendation Letters from 2 Professors / Managers`, bufferDaysBeforeDeadline: 40, priority: 'high' },
      { description: `Order & Apostille official University Transcripts & Degree Certificate`, bufferDaysBeforeDeadline: 35, priority: 'high' },
      { description: `Book & take IELTS Academic / TOEFL iBT English Test (Target: 7.0+)`, bufferDaysBeforeDeadline: 30, priority: 'medium' },
      { description: `Format DevOps & Cloud Engineering CV into Europass / Academic Format`, bufferDaysBeforeDeadline: 20, priority: 'medium' },
      { description: `Submit online application portal form for ${programme.university}`, bufferDaysBeforeDeadline: 7, priority: 'urgent' }
    ];
  } else {
    const prompt = `
You are an expert international academic advisor specializing in MSc Computer Science, Cloud, and Security admissions.
Extract a step-by-step document preparation checklist for an applicant applying to this MSc programme.

Programme: ${programme.name}
University: ${programme.university} (${programme.country})
Degree & Field: ${programme.degree_level} in ${programme.field}
Funding: ${programme.is_fully_funded ? 'Fully Funded Scholarship' : programme.tuition_fee}
Application deadline: ${targetDeadline.toISOString().split('T')[0]}

Candidate Profile:
${userProfile?.raw_resume_text || 'BSc Computer Science / DevOps Engineer'}

Output ONLY a valid JSON array of tasks matching this schema:
[
  {
    "description": "Specific action item description",
    "bufferDaysBeforeDeadline": 45,
    "priority": "urgent" | "high" | "medium" | "low"
  }
]
`;

    try {
      const response = await generateText(prompt, true);
      const parsed = parseJsonResponse<ChecklistTask[]>(response);
      tasksToCreate = Array.isArray(parsed) ? parsed : [];
    } catch (err: any) {
      console.error('⚠️ Gemini Checklist extraction error:', err.message);
      tasksToCreate = [
        { description: `Draft Statement of Purpose for ${programme.name}`, bufferDaysBeforeDeadline: 30, priority: 'urgent' },
        { description: `Collect recommendation letters for ${programme.university}`, bufferDaysBeforeDeadline: 25, priority: 'high' }
      ];
    }
  }

  // Insert generated tasks into tasks table
  const insertedTasks: Task[] = [];
  for (const item of tasksToCreate) {
    if (!item?.description) continue;

    const dueDate = new Date(targetDeadline);
    dueDate.setDate(dueDate.getDate() - (Number(item.bufferDaysBeforeDeadline) || 15));
    // A buffer larger than the time left would put the task in the past.
    if (dueDate.getTime() < Date.now()) dueDate.setTime(Date.now());

    const { data: taskData, error: taskError } = await supabase
      .from('tasks')
      .insert({
        entity_type: 'scholarship',
        entity_id: applicationId,
        description: item.description,
        due_date: dueDate.toISOString(),
        status: 'pending',
        priority: normalizePriority(item.priority)
      })
      .select()
      .single();

    if (!taskError && taskData) {
      insertedTasks.push(taskData as Task);
    } else if (taskError) {
      console.error('⚠️ Could not insert checklist task:', taskError.message);
    }
  }

  return { tasks: insertedTasks, created: true, deadline: targetDeadline, deadlineEstimated };
}
