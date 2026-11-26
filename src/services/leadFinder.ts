import { supabase } from '../lib/supabase';
import { Contact } from '../types/database';

/**
 * Searches for or proposes a hiring contact / recruiter for a target job.
 *
 * We deliberately do NOT invent an email address. A guessed address produces
 * bounces that damage sender reputation, so the caller must supply a verified
 * address (or the existing contact must already have one).
 */
export async function findOrProposeContact(
  company: string,
  roleFocus: string = 'DevOps',
  email?: string
): Promise<Contact> {
  const { data: existing } = await supabase
    .from('contacts')
    .select('*')
    .eq('company', company)
    .limit(1)
    .maybeSingle();

  if (existing) {
    if (email && existing.email !== email) {
      const { data: updated, error: updateError } = await supabase
        .from('contacts')
        .update({
          email,
          confidence_score: 1.0,
          source: 'Manual verification'
        })
        .eq('id', existing.id)
        .select()
        .single();

      if (!updateError && updated) return updated as Contact;
    }

    return existing as Contact;
  }

  const proposedName = `${company} Talent Acquisition / Hiring Team`;

  const { data, error } = await supabase
    .from('contacts')
    .insert({
      name: proposedName,
      role_title: `Technical Recruiter / ${roleFocus} Lead`,
      company: company,
      email: email || null,
      confidence_score: email ? 1.0 : 0.2,
      source: email ? 'Manual verification' : 'Proposed (unverified)'
    })
    .select()
    .single();

  if (error || !data) {
    throw new Error(`Failed to create contact for company ${company}`);
  }

  return data as Contact;
}
