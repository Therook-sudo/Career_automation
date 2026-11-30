import fs from 'fs';
import path from 'path';
import axios from 'axios';
import Parser from 'rss-parser';
import { supabase } from '../lib/supabase';
import { Job } from '../types/database';

const rssParser = new Parser();

// Keyword filter criteria for DevOps/Cloud roles. Scholarship keywords are
// intentionally excluded: scholarships belong to the programme pipeline.
const TITLE_KEYWORDS = [
  'devops',
  'cloud',
  'sre',
  'site reliability',
  'platform',
  'devsecops',
  'infrastructure',
  'security engineer',
  'systems engineer',
  'kubernetes'
];

const TECH_STACK_TAGS = [
  'Kubernetes',
  'Docker',
  'Terraform',
  'AWS',
  'GCP',
  'Azure',
  'CI/CD',
  'Node.js',
  'Python',
  'Ansible',
  'Helm',
  'Prometheus',
  'Grafana',
  'Security'
];

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

function stripHtml(value: string): string {
  return decodeHtmlEntities(value.replace(/<[^>]*>?/gm, ' ')).replace(/\s+/g, ' ').trim();
}

function parseDate(value: string | undefined): string {
  const date = value ? new Date(value) : new Date();
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

/**
 * Resolves Google Alerts redirect links and strips tracking parameters so the
 * same posting is not stored twice under different URLs.
 */
function canonicalizeUrl(rawUrl: string): string | null {
  if (!rawUrl) return null;

  let candidate = decodeHtmlEntities(rawUrl.trim());
  try {
    const parsed = new URL(candidate);

    if (parsed.hostname.includes('google.') && parsed.pathname === '/url') {
      const target = parsed.searchParams.get('url');
      if (target) candidate = target;
    }

    const cleaned = new URL(candidate);
    if (!/^https?:$/.test(cleaned.protocol)) return null;

    for (const key of [...cleaned.searchParams.keys()]) {
      if (/^utm_/i.test(key) || ['gclid', 'fbclid', 'mc_cid', 'mc_eid'].includes(key.toLowerCase())) {
        cleaned.searchParams.delete(key);
      }
    }

    cleaned.hash = '';
    if (cleaned.pathname.length > 1 && cleaned.pathname.endsWith('/')) {
      cleaned.pathname = cleaned.pathname.slice(0, -1);
    }

    return cleaned.toString();
  } catch {
    return null;
  }
}

const TITLE_KEYWORD_PATTERNS = TITLE_KEYWORDS.map(
  (keyword) => new RegExp(`\\b${keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i')
);

/**
 * Evaluates whether a job title matches the user's DevOps/Cloud focus.
 *
 * Only the title is checked, on word boundaries: words like "cloud" and
 * "platform" appear in nearly every job description, so matching the
 * description let unrelated roles through, and a plain substring check let
 * "sre" match inside other words.
 */
function isRelevantJob(title: string): boolean {
  return TITLE_KEYWORD_PATTERNS.some((pattern) => pattern.test(title));
}

function mentionsRemote(text: string): boolean {
  return /\bremote\b|\bwork from home\b|\bwfh\b/i.test(text);
}

/**
 * Extracts tech stack tags present in the job title/description.
 */
function extractTechTags(title: string, description: string = ''): string[] {
  const combinedText = `${title} ${description}`.toLowerCase();
  return TECH_STACK_TAGS.filter((tag) => combinedText.includes(tag.toLowerCase()));
}

/**
 * Sourcing Source 1: RemoteOK API.
 */
async function fetchRemoteOKJobs(): Promise<Partial<Job>[]> {
  try {
    const response = await axios.get('https://remoteok.com/api', {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
      timeout: 15000
    });

    if (!Array.isArray(response.data)) return [];

    const jobsData = response.data.slice(1); // First element is disclaimer
    const results: Partial<Job>[] = [];

    for (const item of jobsData) {
      const title = stripHtml(item.position || item.title || '');
      const description = stripHtml(item.description || '');

      if (!isRelevantJob(title)) continue;

      const jobUrl = canonicalizeUrl(
        item.url || item.apply_url || `https://remoteok.com/remote-jobs/${item.id}`
      );
      if (!jobUrl) continue;

      const tags = Array.from(
        new Set([...(Array.isArray(item.tags) ? item.tags.map(String) : []), ...extractTechTags(title, description)])
      );

      results.push({
        title,
        company: item.company || 'Unknown',
        location: item.location || 'Remote',
        is_remote: true,
        tech_stack_tags: tags,
        source: 'RemoteOK',
        job_url: jobUrl,
        description,
        posted_date: parseDate(item.date),
        status: 'open'
      });
    }

    return results;
  } catch (error: any) {
    console.error('⚠️ RemoteOK fetch error:', error.message);
    return [];
  }
}

/**
 * Sourcing Source 2: WeWorkRemotely RSS.
 */
async function fetchWeWorkRemotelyJobs(): Promise<Partial<Job>[]> {
  try {
    const feedUrl = 'https://weworkremotely.com/categories/remote-devops-sysadmin-jobs.rss';
    let feed;
    try {
      const res = await axios.get(feedUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          'Accept': 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8'
        },
        timeout: 10000
      });
      feed = await rssParser.parseString(res.data);
    } catch {
      feed = await rssParser.parseURL(feedUrl);
    }

    const results: Partial<Job>[] = [];

    for (const item of feed.items) {
      const rawTitle = stripHtml(item.title || '');
      const description = stripHtml(item.content || item.summary || '');

      let company = 'Unknown';
      let cleanTitle = rawTitle;
      if (rawTitle.includes(':')) {
        const parts = rawTitle.split(':');
        company = parts[0].trim();
        cleanTitle = parts.slice(1).join(':').trim();
      }

      if (!isRelevantJob(cleanTitle)) continue;

      const jobUrl = canonicalizeUrl(item.link || item.guid || `https://weworkremotely.com/jobs/${item.id}`);
      if (!jobUrl) continue;

      results.push({
        title: cleanTitle,
        company,
        location: 'Remote',
        is_remote: true,
        tech_stack_tags: extractTechTags(cleanTitle, description),
        source: 'WeWorkRemotely',
        job_url: jobUrl,
        description,
        posted_date: parseDate(item.pubDate),
        status: 'open'
      });
    }

    return results;
  } catch (error: any) {
    console.error('⚠️ WeWorkRemotely fetch error:', error.message);
    return [];
  }
}

/**
 * Sourcing Source 3: Google Alerts RSS Feed Integration (supports multiple URLs).
 */
async function fetchGoogleAlertsJobs(): Promise<Partial<Job>[]> {
  const urls: string[] = [];

  // 1. Read from environment variable (comma or newline separated)
  const envUrls = process.env.GOOGLE_ALERTS_RSS_URLS || process.env.GOOGLE_ALERTS_RSS_URL || '';
  if (envUrls) {
    urls.push(...envUrls.split(/[\r\n,]+/).map((u) => u.trim()).filter(Boolean));
  }

  // 2. Read from config/google_alerts.txt across multiple execution paths
  const candidatePaths = [
    path.join(process.cwd(), 'config', 'google_alerts.txt'),
    path.join(__dirname, '..', '..', 'config', 'google_alerts.txt'),
    path.join(__dirname, '..', 'config', 'google_alerts.txt'),
    path.resolve('config/google_alerts.txt')
  ];

  for (const cPath of candidatePaths) {
    if (!fs.existsSync(cPath)) continue;

    try {
      const fileContent = fs.readFileSync(cPath, 'utf8');
      const fileUrls = fileContent
        .split(/\r?\n/)
        .map((u) => u.trim())
        .filter((u) => u && !u.startsWith('#') && u.startsWith('http'));
      urls.push(...fileUrls);
      break;
    } catch (err: any) {
      console.warn(`⚠️ Could not read ${cPath}:`, err.message);
    }
  }

  const uniqueUrls = Array.from(new Set(urls));
  if (uniqueUrls.length === 0) {
    console.log('ℹ️ No Google Alerts RSS URLs configured.');
    return [];
  }

  console.log(`📡 Fetching from ${uniqueUrls.length} Google Alerts RSS feed(s)...`);
  const allResults: Partial<Job>[] = [];

  await Promise.allSettled(
    uniqueUrls.map(async (feedUrl) => {
      try {
        let feed;
        try {
          const res = await axios.get(feedUrl, {
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
              'Accept': 'application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8'
            },
            timeout: 10000
          });
          feed = await rssParser.parseString(res.data);
        } catch {
          feed = await rssParser.parseURL(feedUrl);
        }

        for (const item of feed.items) {
          const rawTitle = stripHtml(item.title || '');
          const description = stripHtml(item.content || item.summary || '');

          const jobUrl = canonicalizeUrl(
            item.link || item.guid || ''
          );
          if (!jobUrl) continue;

          // Extract company from title if "Job Title - Company" or "Job Title | Company"
          let company = 'Google Alerts Lead';
          let title = rawTitle;
          if (rawTitle.includes(' - ')) {
            const parts = rawTitle.split(' - ');
            title = parts[0].trim();
            company = parts.slice(1).join(' - ').trim();
          } else if (rawTitle.includes(' | ')) {
            const parts = rawTitle.split(' | ');
            title = parts[0].trim();
            company = parts.slice(1).join(' | ').trim();
          }

          if (!isRelevantJob(rawTitle)) continue;

          allResults.push({
            title: title || 'DevOps Opportunity',
            company,
            location: mentionsRemote(`${rawTitle} ${description}`) ? 'Remote' : 'Unspecified',
            is_remote: mentionsRemote(`${rawTitle} ${description}`),
            tech_stack_tags: extractTechTags(rawTitle, description),
            source: 'Google Alerts',
            job_url: jobUrl,
            description,
            posted_date: parseDate(item.pubDate),
            status: 'open'
          });
        }
      } catch (err: any) {
        console.error(`⚠️ Error fetching Google Alert feed (${feedUrl}):`, err.message);
      }
    })
  );

  return allResults;
}

/**
 * Main Job Sourcing Orchestrator.
 *
 * `status` is intentionally omitted from the upsert payload: new rows get the
 * schema default ('open'), while existing rows keep their status. This prevents
 * a sourcing sweep from re-opening jobs that the liveness checker closed.
 */
export async function runJobSourcingPipeline(): Promise<{ totalFetched: number; upserted: number }> {
  console.log('🔄 Sourcing jobs from remote feeds & Google Alerts...');

  const [remoteOKJobs, wwrJobs, alertsJobs] = await Promise.all([
    fetchRemoteOKJobs(),
    fetchWeWorkRemotelyJobs(),
    fetchGoogleAlertsJobs()
  ]);

  const byUrl = new Map<string, Partial<Job>>();
  for (const job of [...remoteOKJobs, ...wwrJobs, ...alertsJobs]) {
    if (job.job_url) byUrl.set(job.job_url, job);
  }
  const allJobs = [...byUrl.values()];

  if (allJobs.length === 0) {
    console.log('ℹ️ No new jobs found in current sweep.');
    return { totalFetched: 0, upserted: 0 };
  }

  let upsertedCount = 0;

  for (const job of allJobs) {
    if (!job.job_url) continue;

    const { error } = await supabase.from('jobs').upsert(
      {
        title: job.title,
        company: job.company,
        location: job.location,
        is_remote: job.is_remote,
        tech_stack_tags: job.tech_stack_tags,
        source: job.source,
        job_url: job.job_url,
        description: job.description,
        posted_date: job.posted_date,
        updated_at: new Date().toISOString()
      },
      { onConflict: 'job_url' }
    );

    if (!error) {
      upsertedCount++;
    } else {
      console.error(`⚠️ Upsert error for ${job.job_url}:`, error.message);
    }
  }

  console.log(
    `✅ Sourcing Complete: RemoteOK=${remoteOKJobs.length}, WWR=${wwrJobs.length}, Alerts=${alertsJobs.length}, ` +
      `unique=${allJobs.length}, upserted=${upsertedCount}.`
  );
  return { totalFetched: allJobs.length, upserted: upsertedCount };
}
