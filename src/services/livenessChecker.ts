import axios from 'axios';
import { supabase } from '../lib/supabase';

const MAX_JOBS_PER_RUN = Number(process.env.LIVENESS_MAX_JOBS || 100);
const CONCURRENCY = Number(process.env.LIVENESS_CONCURRENCY || 5);

interface OpenJob {
  id: string;
  title: string;
  company: string;
  job_url: string;
}

async function checkOne(job: OpenJob): Promise<boolean> {
  if (!job.job_url) return false;

  try {
    const response = await axios.get(job.job_url, {
      timeout: 6000,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
      validateStatus: (status) => status < 500
    });

    const bodyText = typeof response.data === 'string' ? response.data.toLowerCase() : '';
    const isClosed =
      response.status === 404 ||
      response.status === 410 ||
      bodyText.includes('job is no longer available') ||
      bodyText.includes('position has been filled') ||
      bodyText.includes('this job has expired');

    if (isClosed) {
      await supabase
        .from('jobs')
        .update({ status: 'closed', last_checked_at: new Date().toISOString() })
        .eq('id', job.id);
      console.log(`🛑 Marked dead job as closed: ${job.title} @ ${job.company}`);
      return true;
    }

    await supabase
      .from('jobs')
      .update({ last_checked_at: new Date().toISOString() })
      .eq('id', job.id);
    return false;
  } catch (err: any) {
    // Non-404 failures and timeouts preserve the 'open' status: a transient
    // network blip should not close a live posting.
    if (err.response?.status === 404 || err.response?.status === 410) {
      await supabase
        .from('jobs')
        .update({ status: 'closed', last_checked_at: new Date().toISOString() })
        .eq('id', job.id);
      console.log(`🛑 Marked dead job as closed: ${job.title} @ ${job.company}`);
      return true;
    }

    await supabase
      .from('jobs')
      .update({ last_checked_at: new Date().toISOString() })
      .eq('id', job.id);
    return false;
  }
}

/**
 * Checks open job URLs and marks expired postings as closed. Jobs are ordered
 * by last_checked_at so every posting is eventually probed instead of the same
 * first 20 rows on each sweep.
 */
export async function checkJobsLiveness(): Promise<{ checked: number; closed: number }> {
  console.log('🔍 Running Job Liveness & Dead Posting Health Check...');

  const { data: openJobs, error } = await supabase
    .from('jobs')
    .select('id, title, company, job_url')
    .eq('status', 'open')
    .order('last_checked_at', { ascending: true, nullsFirst: true })
    .limit(MAX_JOBS_PER_RUN);

  if (error || !openJobs || openJobs.length === 0) {
    return { checked: 0, closed: 0 };
  }

  let closedCount = 0;

  for (let index = 0; index < openJobs.length; index += CONCURRENCY) {
    const batch = openJobs.slice(index, index + CONCURRENCY) as OpenJob[];
    const results = await Promise.allSettled(batch.map((job) => checkOne(job)));

    for (const result of results) {
      if (result.status === 'fulfilled' && result.value) closedCount++;
    }
  }

  console.log(`✅ Liveness Sweep Finished: ${openJobs.length} checked, ${closedCount} closed.`);
  return { checked: openJobs.length, closed: closedCount };
}
