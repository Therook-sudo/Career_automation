import { supabase } from '../lib/supabase';
import { Contact } from '../types/database';

/**
 * Company names the sourcers use when they could not parse a real one. Many
 * unrelated jobs share these, so they must never be used to match a contact.
 */
const PLACEHOLDER_COMPANIES = new Set(
  ['google alerts lead', 'unknown', 'target company', ''].map((name) => name.toLowerCase())
);

function isPlaceholderCompany(company: string): boolean {
  return PLACEHOLDER_COMPANIES.has(company.trim().toLowerCase());
}

/**
 * Searches for or proposes a hiring contact / recruiter for a target job.
 *
 * We deliberately do NOT invent an email address. A guessed address produces
 * bounces that damage sender reputation, so the caller must supply a verified
 * address (or the existing contact must already have one).
 *
 * Matching rules:
 *   - With an email: the contact is identified by that email. An existing
 *     contact's email is never overwritten (that would re-point its sent
 *     history at a different person).
 *   - Without an email: reuse a contact at the same (real) company that
 *     already has a verified email; otherwise return an unsaved proposal.
 */
export async function findOrProposeContact(
  company: string,
  roleFocus: string = 'DevOps',
  email?: string
): Promise<Contact> {
  const normalizedEmail = email?.trim().toLowerCase();

  if (normalizedEmail) {
    const { data: byEmail } = await supabase
      .from('contacts')
      .select('*')
      // Case-insensitive exact match; escape LIKE wildcards ('_' is common in emails).
      .ilike('email', normalizedEmail.replace(/[\\%_]/g, (character) => `\\${character}`))
      .limit(1)
      .maybeSingle();
    if (byEmail) return byEmail as Contact;

    const { data, error } = await supabase
      .from('contacts')
      .insert({
        name: isPlaceholderCompany(company) ? 'Hiring Team' : `${company} Talent Acquisition / Hiring Team`,
        role_title: `Technical Recruiter / ${roleFocus} Lead`,
        company,
        email: normalizedEmail,
        confidence_score: 1.0,
        source: 'Manual verification'
      })
      .select()
      .single();

    if (error || !data) {
      throw new Error(`Failed to create contact for company ${company}: ${error?.message || 'unknown error'}`);
    }
    return data as Contact;
  }

  if (!isPlaceholderCompany(company)) {
    const { data: existing } = await supabase
      .from('contacts')
      .select('*')
      .eq('company', company)
      .not('email', 'is', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (existing) return existing as Contact;
  }

  // Nothing verified on file: propose without saving a row. The caller asks
  // the user for an address before anything is queued.
  return {
    id: '',
    name: isPlaceholderCompany(company) ? 'Hiring Team (company unknown)' : `${company} Talent Acquisition / Hiring Team`,
    role_title: `Technical Recruiter / ${roleFocus} Lead`,
    company,
    confidence_score: 0.2,
    source: 'Proposed (unverified)'
  };
}
