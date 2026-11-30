import { Telegraf } from 'telegraf';
import dotenv from 'dotenv';
import type http from 'http';
import { supabase } from '../lib/supabase';
import { escapeMarkdown, truncate } from '../lib/telegram';
import { runJobSourcingPipeline } from '../services/jobFetcher';
import { tailorResumeForJob, getBaseProfile } from '../services/aiTailor';
import { findOrProposeContact } from '../services/leadFinder';
import {
  scheduleOutreachEmail,
  processScheduledOutreach,
  listPendingOutreach
} from '../services/emailOutreach';
import { runScholarshipSourcingPipeline } from '../services/scholarshipFetcher';
import { generateScholarshipChecklist } from '../services/checklistGenerator';
import { generateSopForProgramme } from '../services/sopGenerator';
import { computeWeeklyMetrics } from '../services/metricsEngine';
import { evaluateJobFit } from '../services/jobEvaluator';
import { checkJobsLiveness } from '../services/livenessChecker';
import { generateInterviewPrep } from '../services/interviewPrep';
import { generatePortalAnswer } from '../services/applicationAnswers';
import { startOutreachWebhookServer } from '../services/outreachWebhook';

dotenv.config();

const botToken = process.env.TELEGRAM_BOT_TOKEN;
if (!botToken) {
  console.error('❌ TELEGRAM_BOT_TOKEN is required in environment variables!');
  process.exit(1);
}

const allowedUserId = process.env.TELEGRAM_ALLOWED_USER_ID;
if (!allowedUserId) {
  console.error(
    '❌ TELEGRAM_ALLOWED_USER_ID is required. Refusing to start an unauthenticated bot.'
  );
  process.exit(1);
}

const bot = new Telegraf(botToken);

// Authorization middleware: fail closed.
bot.use(async (ctx, next) => {
  if (!ctx.from || ctx.from.id.toString() !== allowedUserId.toString()) {
    return ctx.reply('⛔ Unauthorized access. This bot is configured for a private pipeline.');
  }
  return next();
});

// /start command
bot.start((ctx) => {
  return ctx.reply(
    `🤖 *Autonomous Career & Scholarship Pipeline Bot*\n\n` +
      `Welcome! Your personal DevOps/Cloud career sourcing and Masters scholarship tracking system is active.\n\n` +
      `📌 *Quick Commands*:\n` +
      `• /dashboard - View pipeline overview & stats\n` +
      `• /jobs - Browse jobs with AI Match Score (1-5 ⭐)\n` +
      `• /jobs_remote - Browse remote-only roles\n` +
      `• /fetch_jobs - Pull fresh jobs from RSS feeds now\n` +
      `• /apply <job_id> - Tailor CV for a specific job\n` +
      `• /status <job_id> <status> - Mark applied, interview, offer...\n` +
      `• /prep <job_id> - Generate STAR Method interview prep\n` +
      `• /answer <job_id> <q> - Generate portal form answer\n` +
      `• /outreach <job_id> [email] - Draft & schedule cold email\n` +
      `• /outreach_pending - View scheduled cold emails\n` +
      `• /schools - View upcoming MSc programmes\n` +
      `• /scholarships - View fully-funded scholarships\n` +
      `• /fetch_schools - Refresh programme/scholarship seeds\n` +
      `• /checklist <school_id> - Generate AI application checklist\n` +
      `• /sop <school_id> - Generate Statement of Purpose (SOP)\n` +
      `• /sop_sample <text> - Save your writing style guide\n` +
      `• /tasks - View active application tasks\n` +
      `• /done <task_id> - Mark a task completed\n` +
      `• /resume - View or update your base CV profile\n` +
      `• /help - Full command list`,
    { parse_mode: 'Markdown' }
  );
});

// /help command
bot.help((ctx) => {
  return ctx.reply(
    `🛠 *Pipeline Commands Reference*\n\n` +
      `*System A – Career Pipeline*:\n` +
      `• /jobs - Show recent DevOps jobs with 1-5⭐ score & skill gaps\n` +
      `• /jobs refresh - Fetch fresh RSS feeds & show jobs\n` +
      `• /jobs rescore - Re-run AI scoring for the latest jobs\n` +
      `• /jobs_remote - Show remote-only job listings\n` +
      `• /fetch_jobs - Run automated job scrapers now\n` +
      `• /check_liveness - Verify open job links & mark expired as closed\n` +
      `• /apply <job_id> - Tailor CV & create application record\n` +
      `• /status <job_id> <status> - planning, applied, interview, offer, rejected, no\\_response\n` +
      `• /prep <job_id> - STAR Method interview prep stories\n` +
      `• /answer <job_id> <question> - Answer portal form questions\n` +
      `• /outreach <job_id> [email] - Discover recruiter & schedule email\n` +
      `• /outreach_pending - Show cold emails waiting to send\n\n` +
      `*System B – Scholarship & School Tracker*:\n` +
      `• /schools - Show upcoming MSc programmes\n` +
      `• /scholarships - Show fully-funded scholarships\n` +
      `• /fetch_schools - Run school sourcing sweep\n` +
      `• /checklist <school_id> - Generate AI task checklist\n` +
      `• /deadline <school_id> YYYY-MM-DD - Store the real application deadline\n` +
      `• /sop <school_id> - Generate Statement of Purpose (SOP)\n` +
      `• /sop_sample <text> - Save your personal SOP writing style guide\n\n` +
      `*Unified Tools*:\n` +
      `• /dashboard - Live 7-day pipeline summary\n` +
      `• /tasks - Daily tasks & deadline checklist\n` +
      `• /done <task_id> - Mark a task completed\n` +
      `• /report - Weekly AI synthesis & funnel velocity digest\n` +
      `• /resume - View your base CV profile\n` +
      `• /resume update <text> - Replace your base CV profile\n` +
      `• /resume name <full name> - Name used to sign emails & SOPs\n` +
      `• /resume headline <text> - One-line professional headline`,
    { parse_mode: 'Markdown' }
  );
});

function safeUrl(url: unknown): string {
  return String(url || '').replace(/\(/g, '%28').replace(/\)/g, '%29');
}

function starsFor(score: number): string {
  return '⭐'.repeat(Math.min(5, Math.max(1, Math.round(Number(score) || 1))));
}

// /fetch_jobs command
bot.command('fetch_jobs', async (ctx) => {
  await ctx.reply(
    '🔍 *Running DevOps/Cloud Job Sourcing Pipeline...*\nFetching from RemoteOK, WeWorkRemotely and Google Alerts feeds...',
    { parse_mode: 'Markdown' }
  );
  try {
    const stats = await runJobSourcingPipeline();
    return ctx.reply(
      `✅ *Job Sourcing Complete*\n` +
        `• Matching Jobs Sourced: *${stats.totalFetched}*\n` +
        `• Database Updates/Upserts: *${stats.upserted}*\n\n` +
        `Use /jobs to list items with AI match scores!`,
      { parse_mode: 'Markdown' }
    );
  } catch (error: any) {
    console.error('Job fetch command error:', error);
    return ctx.reply('⚠️ Failed to complete job sourcing sweep.');
  }
});

// /check_liveness command
bot.command('check_liveness', async (ctx) => {
  await ctx.reply('🔍 *Checking Open Job Links Health & Expiry...*', { parse_mode: 'Markdown' });
  try {
    const result = await checkJobsLiveness();
    return ctx.reply(
      `✅ *Job Liveness Check Finished*\n` +
        `• Total Links Tested: *${result.checked}*\n` +
        `• Dead/Expired Jobs Marked Closed: *${result.closed}*`,
      { parse_mode: 'Markdown' }
    );
  } catch (error: any) {
    console.error('Liveness check command error:', error);
    return ctx.reply('⚠️ Failed to run liveness check.');
  }
});

// /dashboard command
bot.command('dashboard', async (ctx) => {
  try {
    const { count: openJobsCount } = await supabase
      .from('jobs')
      .select('*', { count: 'exact', head: true })
      .eq('status', 'open');
    const { count: appliedCount } = await supabase
      .from('job_applications')
      .select('*', { count: 'exact', head: true })
      .in('status', SUBMITTED_STATUSES);
    const { count: interviewsCount } = await supabase
      .from('job_applications')
      .select('*', { count: 'exact', head: true })
      .eq('status', 'interview');
    const { count: schoolsCount } = await supabase
      .from('programmes')
      .select('*', { count: 'exact', head: true });
    const { count: pendingTasksCount } = await supabase
      .from('tasks')
      .select('*', { count: 'exact', head: true })
      .eq('status', 'pending');

    return ctx.reply(
      `📊 *Unified Pipeline Dashboard*\n` +
        `───────────────\n` +
        `💼 *Career Pipeline*:\n` +
        `• Open Sourced Jobs: *${openJobsCount || 0}*\n` +
        `• Applications Sent: *${appliedCount || 0}*\n` +
        `• Active Interviews: *${interviewsCount || 0}*\n\n` +
        `🎓 *School & Scholarship Tracker*:\n` +
        `• MSc Programmes Tracked: *${schoolsCount || 0}*\n` +
        `• Pending Tasks/Checklists: *${pendingTasksCount || 0}*\n` +
        `───────────────\n` +
        `💡 _Tip: Use /jobs or /schools to inspect individual opportunities._`,
      { parse_mode: 'Markdown' }
    );
  } catch (error: any) {
    console.error('Error fetching dashboard stats:', error);
    return ctx.reply('⚠️ Error loading dashboard. Please verify Supabase credentials.');
  }
});

// Shared renderer for /jobs and /jobs_remote
async function renderJobs(
  ctx: any,
  options: { remoteOnly: boolean; shouldFetch: boolean; shouldRescore: boolean }
): Promise<void> {
  let query = supabase
    .from('jobs')
    .select('*')
    .eq('status', 'open')
    .order('created_at', { ascending: false })
    .limit(4);

  if (options.remoteOnly) query = query.eq('is_remote', true);

  let { data: jobs, error } = await query;
  if (error) throw error;

  // If database is empty or user requested refresh, trigger sourcing.
  if (!jobs || jobs.length === 0 || options.shouldFetch) {
    await ctx.reply(
      '🔍 *Sourcing fresh DevOps/Cloud roles from Google Alerts RSS & remote feeds...*',
      { parse_mode: 'Markdown' }
    );
    await runJobSourcingPipeline();

    let freshQuery = supabase
      .from('jobs')
      .select('*')
      .eq('status', 'open')
      .order('created_at', { ascending: false })
      .limit(4);
    if (options.remoteOnly) freshQuery = freshQuery.eq('is_remote', true);

    const { data: freshJobs, error: freshErr } = await freshQuery;
    if (freshErr) throw freshErr;
    jobs = freshJobs;

    if (!jobs || jobs.length === 0) {
      await ctx.reply(
        '📭 No open jobs found after sweep. Check your RSS feeds in `config/google_alerts.txt` or run /fetch_jobs again.',
        { parse_mode: 'Markdown' }
      );
      return;
    }
  }

  await ctx.reply('🧠 *Evaluating Job Match Scores & Skill Gaps with Gemini AI...*', {
    parse_mode: 'Markdown'
  });

  let message = `🚀 *Latest ${options.remoteOnly ? 'Remote ' : ''}Jobs with AI Match Scores*\n\n`;

  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i];
    let scoreStars = '⭐⭐⭐';
    let matchedStr = job.tech_stack_tags?.length ? job.tech_stack_tags.join(', ') : 'DevOps';
    let gapStr = 'None';
    let summary = '';

    try {
      const evalResult = await evaluateJobFit(job.id, options.shouldRescore);
      scoreStars = starsFor(evalResult.match_score);
      matchedStr = evalResult.matched_skills.join(', ') || matchedStr;
      gapStr = evalResult.skill_gaps.join(', ') || 'None';
      summary = evalResult.fit_summary || '';
    } catch (err) {
      console.error(`Could not evaluate job ${job.id}:`, err);
    }

    message += `${i + 1}. *${escapeMarkdown(job.title)}* @ ${escapeMarkdown(job.company)}\n`;
    message += ` Match Score: ${scoreStars}\n`;
    message += `📍 ${escapeMarkdown(job.location)} ${job.is_remote ? '(Remote)' : ''}\n`;
    message += `✅ Matched: \`${escapeMarkdown(matchedStr)}\`\n`;
    message += `⚠️ Skill Gap: \`${escapeMarkdown(gapStr)}\`\n`;
    if (summary) message += `🧭 ${escapeMarkdown(truncate(summary, 220))}\n`;
    message += `🆔 ID: \`${job.id}\`\n`;
    message += `🔗 [Apply Link](${safeUrl(job.job_url)})\n\n`;
  }

  message += `💡 _Tip: Run \`/jobs refresh\` or \`/fetch_jobs\` to pull the newest feeds. Use \`/jobs rescore\` to force fresh AI scoring._`;
  await ctx.reply(message, {
    parse_mode: 'Markdown',
    link_preview_options: { is_disabled: true }
  });
}

// /jobs command
bot.command('jobs', async (ctx) => {
  const optionsText = ctx.message.text
    .replace(/^\/jobs(@\w+)?(\s+|$)/i, '')
    .trim()
    .toLowerCase();

  try {
    await renderJobs(ctx, {
      remoteOnly: false,
      shouldFetch: ['fetch', 'refresh', 'sync'].includes(optionsText),
      shouldRescore: optionsText === 'rescore'
    });
  } catch (error: any) {
    console.error('Error fetching jobs:', error);
    await ctx.reply(`⚠️ Failed to query jobs: ${error.message || 'Database error'}`);
  }
});

// /jobs_remote command
bot.command('jobs_remote', async (ctx) => {
  const optionsText = ctx.message.text
    .replace(/^\/jobs_remote(@\w+)?(\s+|$)/i, '')
    .trim()
    .toLowerCase();

  try {
    await renderJobs(ctx, {
      remoteOnly: true,
      shouldFetch: ['fetch', 'refresh', 'sync'].includes(optionsText),
      shouldRescore: optionsText === 'rescore'
    });
  } catch (error: any) {
    console.error('Error fetching remote jobs:', error);
    await ctx.reply(`⚠️ Failed to query remote jobs: ${error.message || 'Database error'}`);
  }
});

// /apply <job_id> command
bot.command('apply', async (ctx) => {
  const jobId = ctx.message.text.split(' ')[1]?.trim();
  if (!jobId) {
    return ctx.reply('⚠️ Usage: `/apply <job_id>`', { parse_mode: 'Markdown' });
  }

  await ctx.reply(`🧠 *Tailoring Resume with Gemini AI for Job ID:* \`${jobId}\`...`, {
    parse_mode: 'Markdown'
  });

  try {
    const tailored = await tailorResumeForJob(jobId);
    if (!tailored) return ctx.reply('⚠️ Failed to generate tailored resume.');

    let message = `✅ *Resume Tailored Successfully!*\n\n`;
    message += `📝 *Summary Profile*:\n${escapeMarkdown(tailored.tailored_summary)}\n\n`;
    message += `🔑 *Matched Keywords*:\n\`${escapeMarkdown(tailored.tailored_keywords.join(', '))}\`\n\n`;
    message += `🎯 *Key Custom Bullet Points*:\n`;
    tailored.custom_bullets.forEach((bullet) => {
      message += `• ${escapeMarkdown(bullet)}\n`;
    });
    message += `\n💡 _Use /prep ${jobId} for STAR interview prep, or /outreach ${jobId} to draft cold outreach._`;

    return ctx.reply(message, { parse_mode: 'Markdown' });
  } catch (error: any) {
    console.error('Apply command error:', error);
    return ctx.reply(`⚠️ Error tailoring resume: ${escapeMarkdown(error.message)}`);
  }
});

const APPLICATION_STATUSES = ['planning', 'applied', 'interview', 'offer', 'rejected', 'no_response'] as const;
const SUBMITTED_STATUSES = ['applied', 'interview', 'offer', 'rejected', 'no_response'];

// /status <job_id> <status> - move an application through the funnel
bot.command('status', async (ctx) => {
  const [, jobId, rawStatus] = ctx.message.text.trim().split(/\s+/);
  const status = rawStatus?.toLowerCase().replace('-', '_');

  if (!jobId || !status || !(APPLICATION_STATUSES as readonly string[]).includes(status)) {
    return ctx.reply(
      `⚠️ Usage: \`/status <job_id> <status>\`\nStatus is one of: ${APPLICATION_STATUSES.map((s) => `\`${s}\``).join(', ')}`,
      { parse_mode: 'Markdown' }
    );
  }

  try {
    const { data: job } = await supabase.from('jobs').select('id, title, company').eq('id', jobId).maybeSingle();
    if (!job) {
      return ctx.reply(`⚠️ Job \`${escapeMarkdown(jobId)}\` not found.`, { parse_mode: 'Markdown' });
    }

    const now = new Date().toISOString();
    const { data: existing, error: lookupError } = await supabase
      .from('job_applications')
      .select('id, date_applied')
      .eq('job_id', jobId)
      .maybeSingle();
    if (lookupError) throw lookupError;

    // date_applied is the real submission date: set it the first time the
    // application leaves 'planning', and never move it afterwards.
    const dateApplied =
      existing?.date_applied || (SUBMITTED_STATUSES.includes(status) ? now : null);

    if (existing) {
      const { error } = await supabase
        .from('job_applications')
        .update({ status, last_update: now, date_applied: dateApplied })
        .eq('id', existing.id);
      if (error) throw error;
    } else {
      const { error } = await supabase.from('job_applications').insert({
        job_id: jobId,
        status,
        application_channel: 'portal',
        date_applied: dateApplied,
        last_update: now
      });
      if (error) throw error;
    }

    return ctx.reply(
      `✅ *${escapeMarkdown(job.title)}* @ ${escapeMarkdown(job.company)} is now *${status.replace('_', ' ')}*.` +
        (dateApplied ? `\n📅 Applied: ${new Date(dateApplied).toLocaleDateString()}` : ''),
      { parse_mode: 'Markdown' }
    );
  } catch (error: any) {
    console.error('Status command error:', error);
    return ctx.reply(`⚠️ Failed to update status: ${escapeMarkdown(error.message)}`);
  }
});

// /prep <job_id> command - STAR Method Interview Prep
bot.command('prep', async (ctx) => {
  const jobId = ctx.message.text.split(' ')[1]?.trim();
  if (!jobId) {
    return ctx.reply('⚠️ Usage: `/prep <job_id>`', { parse_mode: 'Markdown' });
  }

  await ctx.reply(`🎯 *Generating STAR Method Interview Prep for Job ID:* \`${jobId}\`...`, {
    parse_mode: 'Markdown'
  });

  try {
    const prep = await generateInterviewPrep(jobId);

    let message = `🎯 *STAR Interview Preparation Guide*\n`;
    message += `💼 *Role*: ${escapeMarkdown(prep.role_title)} @ ${escapeMarkdown(prep.company)}\n\n`;
    message += `📖 *STAR Stories*:\n`;
    prep.star_stories.forEach((story, idx) => {
      message += `*Story #${idx + 1}*\n`;
      message += `• *Situation*: ${escapeMarkdown(story.situation)}\n`;
      message += `• *Task*: ${escapeMarkdown(story.task)}\n`;
      message += `• *Action*: ${escapeMarkdown(story.action)}\n`;
      message += `• *Result*: ${escapeMarkdown(story.result)}\n\n`;
    });

    message += `❓ *Top Technical Questions to Prepare*:\n`;
    prep.technical_questions.forEach((question) => {
      message += `• ${escapeMarkdown(question)}\n`;
    });

    return ctx.reply(message, { parse_mode: 'Markdown' });
  } catch (error: any) {
    console.error('Prep command error:', error);
    return ctx.reply(`⚠️ Error generating interview prep: ${escapeMarkdown(error.message)}`);
  }
});

// /answer <job_id> <question_text> command - Portal Form Answer Assistant
bot.command('answer', async (ctx) => {
  const parts = ctx.message.text.split(' ');
  if (parts.length < 3) {
    return ctx.reply(
      '⚠️ Usage: `/answer <job_id> <your portal question text>`\nExample: `/answer 123e4567-e89b Why do you want to join Canva?`',
      { parse_mode: 'Markdown' }
    );
  }

  const jobId = parts[1].trim();
  const questionText = parts.slice(2).join(' ').trim();

  await ctx.reply(
    `✍️ *Generating Grounded Form Answer for Question:* "${escapeMarkdown(questionText)}"...`,
    { parse_mode: 'Markdown' }
  );

  try {
    const answer = await generatePortalAnswer(jobId, questionText);
    return ctx.reply(
      `📝 *Generated Portal Answer*:\n\n"${escapeMarkdown(answer)}"\n\n` +
        `💡 _Ready to copy and paste into your application form!_`,
      { parse_mode: 'Markdown' }
    );
  } catch (error: any) {
    console.error('Answer command error:', error);
    return ctx.reply(`⚠️ Error generating answer: ${escapeMarkdown(error.message)}`);
  }
});

// /outreach <job_id> [verified_email]
bot.command('outreach', async (ctx) => {
  const parts = ctx.message.text.split(' ');
  const jobId = parts[1]?.trim();
  const suppliedEmail = parts.slice(2).join(' ').trim();

  if (!jobId) {
    return ctx.reply('⚠️ Usage: `/outreach <job_id> [verified_recruiter_email]`', {
      parse_mode: 'Markdown'
    });
  }

  await ctx.reply(
    `🔍 *Finding Hiring Contact & Drafting Email for Job:* \`${jobId}\`...`,
    { parse_mode: 'Markdown' }
  );

  try {
    const { data: job } = await supabase
      .from('jobs')
      .select('company, title')
      .eq('id', jobId)
      .maybeSingle();
    if (!job) {
      return ctx.reply(`⚠️ Job \`${escapeMarkdown(jobId)}\` not found. Use /jobs to see valid IDs.`, {
        parse_mode: 'Markdown'
      });
    }
    const company = job.company || 'Unknown';

    // Emails are signed with the profile name; never send one signed "Candidate".
    const profile = await getBaseProfile();
    const fullName = profile?.full_name?.trim() || '';
    if (!fullName || ['candidate', 'devops candidate'].includes(fullName.toLowerCase())) {
      return ctx.reply(
        '⚠️ Set the name your emails are signed with first:\n`/resume name Your Full Name`',
        { parse_mode: 'Markdown' }
      );
    }

    const contact = await findOrProposeContact(company, 'DevOps', suppliedEmail || undefined);
    if (!contact.email) {
      return ctx.reply(
        `👤 *Proposed contact*: ${escapeMarkdown(contact.name)} (${escapeMarkdown(contact.role_title || 'Hiring Lead')})\n\n` +
          `⚠️ No verified email is on file. I will not invent one because bounced guesses damage sender reputation.\n\n` +
          `Reply with:\n\`/outreach ${jobId} recruiter@company.com\``,
        { parse_mode: 'Markdown' }
      );
    }

    const outreach = await scheduleOutreachEmail(jobId, contact.id, 1, 0);

    if (outreach.status !== 'scheduled') {
      return ctx.reply(
        `ℹ️ Outreach already exists for this job/contact (stage ${outreach.follow_up_sequence_id}, status: *${escapeMarkdown(
          outreach.status
        )}*).\nUse \`/outreach_pending\` to inspect the queue.`,
        { parse_mode: 'Markdown' }
      );
    }

    let message = `📧 *Cold Email Drafted & Scheduled!*\n\n`;
    message += `👤 *Contact*: ${escapeMarkdown(contact.name)} (${escapeMarkdown(contact.role_title || 'Hiring Lead')})\n`;
    message += `📬 *Email*: \`${escapeMarkdown(contact.email)}\`\n\n`;
    message += `📌 *Subject*: ${escapeMarkdown(outreach.subject || '')}\n\n`;
    message += `📜 *Body*:\n${escapeMarkdown(outreach.body)}\n\n`;
    message += `✅ *Queued for dispatch*: ${new Date(outreach.send_at).toLocaleString()}\n`;
    message += `_The background dispatcher sends due emails every 5 minutes (max ${Number(
      process.env.OUTREACH_DAILY_CAP || 15
    )}/day). Follow-ups are queued automatically after each successful send._`;

    return ctx.reply(message, { parse_mode: 'Markdown' });
  } catch (error: any) {
    console.error('Outreach command error:', error);
    return ctx.reply(`⚠️ Error generating outreach: ${escapeMarkdown(error.message)}`);
  }
});

// /outreach_pending command
bot.command('outreach_pending', async (ctx) => {
  try {
    const pending = await listPendingOutreach(10);
    if (pending.length === 0) {
      return ctx.reply('📭 No cold emails are currently queued.');
    }

    let message = `📬 *Pending Cold Emails*\n\n`;
    pending.forEach((item, index) => {
      message += `${index + 1}. *${escapeMarkdown(item.contacts?.company || 'Company')}* — ${escapeMarkdown(
        item.contacts?.name || 'Recruiter'
      )}\n`;
      message += `   📧 \`${escapeMarkdown(item.contacts?.email || 'no email')}\`\n`;
      message += `   📌 ${escapeMarkdown(truncate(item.subject || 'No subject', 80))}\n`;
      message += `   📅 ${new Date(item.send_at).toLocaleString()} · Stage ${item.follow_up_sequence_id}\n`;
      message += `   🆔 \`${item.id}\`\n\n`;
    });

    return ctx.reply(message, { parse_mode: 'Markdown' });
  } catch (error: any) {
    console.error('Outreach pending command error:', error);
    return ctx.reply('⚠️ Failed to query pending outreach.');
  }
});

// /schools command
bot.command('schools', async (ctx) => {
  try {
    const { data: programmes, error } = await supabase
      .from('programmes')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(5);

    if (error) throw error;
    if (!programmes || programmes.length === 0) {
      return ctx.reply('📭 No MSc programmes stored in database yet. Use /fetch_schools to load opportunities!');
    }

    let message = `🎓 *MSc Programmes Tracked*\n\n`;
    programmes.forEach((prog, idx) => {
      message += `${idx + 1}. *${escapeMarkdown(prog.name)}*\n`;
      message += `🏛 ${escapeMarkdown(prog.university)} (${escapeMarkdown(prog.country)})\n`;
      message += `💰 Funding: ${escapeMarkdown(prog.is_fully_funded ? 'Fully Funded' : prog.tuition_fee || 'Tuition Applies')}\n`;
      message += `🆔 ID: \`${prog.id}\`\n`;
      message += `🔗 [Programme Link](${safeUrl(prog.main_link)})\n\n`;
    });

    return ctx.reply(message, {
      parse_mode: 'Markdown',
      link_preview_options: { is_disabled: true }
    });
  } catch (error: any) {
    console.error('Error fetching programmes:', error);
    return ctx.reply('⚠️ Failed to query programmes table.');
  }
});

// /scholarships command
bot.command('scholarships', async (ctx) => {
  try {
    const { data: scholarships, error } = await supabase
      .from('scholarships')
      .select('*')
      .order('deadline', { ascending: true })
      .limit(5);

    if (error) throw error;
    if (!scholarships || scholarships.length === 0) {
      return ctx.reply('📭 No scholarships found in database yet. Use /fetch_schools to populate!');
    }

    let message = `🏆 *Fully-Funded Scholarships*\n\n`;
    scholarships.forEach((schol, idx) => {
      message += `${idx + 1}. *${escapeMarkdown(schol.name)}*\n`;
      message += `🏛 Provider: ${escapeMarkdown(schol.provider)} (${escapeMarkdown(schol.country || '—')})\n`;
      message += `💰 Coverage: ${escapeMarkdown(schol.coverage)}\n`;
      message += `📅 Deadline: ${schol.deadline ? new Date(schol.deadline).toLocaleDateString() : 'Not set (check the official site)'}\n`;
      message += `🆔 ID: \`${schol.id}\`\n\n`;
    });

    return ctx.reply(message, { parse_mode: 'Markdown' });
  } catch (error: any) {
    console.error('Error fetching scholarships:', error);
    return ctx.reply('⚠️ Failed to query scholarships table.');
  }
});

// /fetch_schools command
bot.command('fetch_schools', async (ctx) => {
  await ctx.reply('🎓 *Running School & Scholarship Sourcing Sweep...*', { parse_mode: 'Markdown' });
  try {
    const stats = await runScholarshipSourcingPipeline();
    return ctx.reply(
      `✅ *School Sourcing Complete*\n` +
        `• Programmes Upserted: *${stats.programmesCount}*\n` +
        `• Scholarships Upserted: *${stats.scholarshipsCount}*\n\n` +
        `Use /schools or /scholarships to inspect them.`,
      { parse_mode: 'Markdown' }
    );
  } catch (error: any) {
    console.error('School fetch command error:', error);
    return ctx.reply('⚠️ Failed to complete school sourcing sweep.');
  }
});

// /checklist <school_id> command
bot.command('checklist', async (ctx) => {
  const schoolId = ctx.message.text.split(' ')[1]?.trim();
  if (!schoolId) {
    return ctx.reply('⚠️ Usage: `/checklist <school_id>`', { parse_mode: 'Markdown' });
  }

  await ctx.reply(
    `🧠 *Generating AI Application Checklist for School ID:* \`${schoolId}\`...`,
    { parse_mode: 'Markdown' }
  );

  try {
    const { tasks, created, deadline, deadlineEstimated } = await generateScholarshipChecklist(schoolId);
    if (tasks.length === 0) {
      return ctx.reply('⚠️ No checklist tasks could be generated for that programme.');
    }

    let message = created
      ? `📋 *Application Tasks Checklist Generated!*\n`
      : `📋 *This programme already has open tasks* (nothing new created):\n`;
    message += deadlineEstimated
      ? `⚠️ No real deadline stored, so due dates count back from an *estimate* (${deadline.toLocaleDateString()}). Set it with \`/deadline ${schoolId} YYYY-MM-DD\`.\n\n`
      : `📅 Deadline: ${deadline.toLocaleDateString()}\n\n`;
    tasks.forEach((task, idx) => {
      message += `${idx + 1}. [${task.priority.toUpperCase()}] ${escapeMarkdown(task.description)}\n`;
      message += `   📅 Due: ${new Date(task.due_date).toLocaleDateString()} · 🆔 \`${task.id}\`\n\n`;
    });

    message += `💡 _Use /tasks to view your schedule and /done <ID> to tick items off._`;
    return ctx.reply(message, { parse_mode: 'Markdown' });
  } catch (error: any) {
    console.error('Checklist command error:', error);
    return ctx.reply(`⚠️ Error generating checklist: ${escapeMarkdown(error.message)}`);
  }
});

// /deadline <school_id> <YYYY-MM-DD> - store the real application deadline
bot.command('deadline', async (ctx) => {
  const [, schoolId, dateText] = ctx.message.text.trim().split(/\s+/);
  const date = dateText && /^\d{4}-\d{2}-\d{2}$/.test(dateText) ? new Date(`${dateText}T23:59:00Z`) : null;
  if (!schoolId || !date || Number.isNaN(date.getTime())) {
    return ctx.reply('⚠️ Usage: `/deadline <school_id> YYYY-MM-DD`', { parse_mode: 'Markdown' });
  }

  try {
    const { data, error } = await supabase
      .from('programmes')
      .update({ application_deadline: date.toISOString() })
      .eq('id', schoolId)
      .select('name')
      .maybeSingle();
    if (error) throw error;
    if (!data) {
      return ctx.reply(`⚠️ Programme \`${escapeMarkdown(schoolId)}\` not found.`, { parse_mode: 'Markdown' });
    }

    // Keep the linked scholarship in step so /scholarships shows the real date.
    await supabase.from('scholarships').update({ deadline: date.toISOString() }).eq('programme_id', schoolId);

    return ctx.reply(
      `✅ Deadline for *${escapeMarkdown(data.name)}* set to ${date.toLocaleDateString()}.\n` +
        `_Existing checklist tasks keep their dates; new checklists count back from this deadline._`,
      { parse_mode: 'Markdown' }
    );
  } catch (error: any) {
    console.error('Deadline command error:', error);
    return ctx.reply(
      `⚠️ Failed to set deadline: ${error.message}\n(Has supabase/migrations/002_bugfixes.sql been run?)`
    );
  }
});

// /sop <school_id> command (also aliases /sop sample <text>)
bot.command('sop', async (ctx) => {
  const rawText = ctx.message.text.replace(/^\/sop(@\w+)?(\s+|$)/i, '').trim();
  const parts = rawText.split(/\s+/);
  const firstWord = parts[0]?.toLowerCase();

  if (firstWord === 'sample' || firstWord === 'style') {
    const sampleText = rawText.replace(/^(sample|style)\s*/i, '').trim();
    return handleSaveSopSample(ctx, sampleText);
  }

  const schoolId = parts[0]?.trim();
  if (!schoolId) {
    return ctx.reply(
      `✍️ *Statement of Purpose (SOP) Commands*:\n\n` +
        `• \`/sop <school_id>\` - Generate an AI-tailored SOP for a specific MSc programme\n` +
        `• \`/sop_sample <paste sample>\` - Save your personal writing style guide\n` +
        `• \`/schools\` - View all tracked MSc programmes and their IDs`,
      { parse_mode: 'Markdown' }
    );
  }

  await ctx.reply(
    `✍️ *Generating Tailored Statement of Purpose (SOP) for School ID:* \`${schoolId}\`...`,
    { parse_mode: 'Markdown' }
  );

  try {
    const sopDraft = await generateSopForProgramme(schoolId);
    const preview = truncate(sopDraft, 3000);

    return ctx.reply(
      `📜 *Statement of Purpose (SOP) Draft Created!*\n\n` +
        `${escapeMarkdown(preview)}\n\n` +
        `💡 _Full SOP saved to database under the scholarship_applications record._`,
      { parse_mode: 'Markdown' }
    );
  } catch (error: any) {
    console.error('SOP command error:', error);
    return ctx.reply(
      `⚠️ Error generating SOP: ${escapeMarkdown(error.message || 'Invalid School ID or API error')}`
    );
  }
});

// /tasks command
bot.command('tasks', async (ctx) => {
  try {
    const { data: tasks, error } = await supabase
      .from('tasks')
      .select('*')
      .eq('status', 'pending')
      .order('due_date', { ascending: true })
      .limit(5);

    if (error) throw error;
    if (!tasks || tasks.length === 0) {
      return ctx.reply('🎉 No pending tasks due! You are all caught up.');
    }

    let message = `📅 *Active Application Tasks*\n\n`;
    tasks.forEach((task, idx) => {
      const overdue = new Date(task.due_date).getTime() < Date.now() ? ' ⏰ overdue' : '';
      message += `${idx + 1}. [${task.priority.toUpperCase()}] ${escapeMarkdown(task.description)}\n`;
      message += `   📅 Due Date: ${new Date(task.due_date).toLocaleDateString()}${overdue}\n`;
      message += `   🆔 \`${task.id}\`\n\n`;
    });
    message += `💡 _Mark one finished with_ \`/done <task_id>\``;

    return ctx.reply(message, { parse_mode: 'Markdown' });
  } catch (error: any) {
    console.error('Tasks command error:', error);
    return ctx.reply('⚠️ Failed to query tasks.');
  }
});

// /done <task_id> - mark a task completed
bot.command('done', async (ctx) => {
  const taskId = ctx.message.text.trim().split(/\s+/)[1];
  if (!taskId) {
    return ctx.reply('⚠️ Usage: `/done <task_id>` (IDs are listed by /tasks)', { parse_mode: 'Markdown' });
  }

  try {
    const { data, error } = await supabase
      .from('tasks')
      .update({ status: 'completed' })
      .eq('id', taskId)
      .select('description')
      .maybeSingle();
    if (error || !data) {
      return ctx.reply(`⚠️ Task \`${escapeMarkdown(taskId)}\` not found.`, { parse_mode: 'Markdown' });
    }
    return ctx.reply(`✅ Done: ${escapeMarkdown(data.description)}`, { parse_mode: 'Markdown' });
  } catch (error: any) {
    console.error('Done command error:', error);
    return ctx.reply('⚠️ Failed to update task.');
  }
});

// /report command - Weekly AI Performance & Funnel Velocity Synthesis
bot.command('report', async (ctx) => {
  await ctx.reply('📊 *Computing 7-Day Performance Metrics & Funnel Velocity...*', {
    parse_mode: 'Markdown'
  });
  try {
    const report = await computeWeeklyMetrics();

    let message = `🤖 *Weekly Performance & Funnel Velocity Synthesis*\n`;
    message += `📅 *Period*: ${report.weekStart} to ${report.weekEnd}\n\n`;
    message += `📈 *Activity & Funnel Metrics*:\n`;
    message += `• Sourced Jobs: *${report.sourcedJobsCount}*\n`;
    message += `• Applications Submitted: *${report.applicationsSentCount}*\n`;
    message += `• Recruiter Cold Emails Sent: *${report.outreachSentCount}*\n`;
    message += `• Cold Email Reply Rate: *${report.emailReplyRate}%*\n`;
    message += `• Active Interviews: *${report.interviewsCount}*\n`;
    message += `• Offers This Week: *${report.offersCount}*\n`;
    message += `• Offer Rate (all-time): *${report.acceptanceRate}%*\n`;
    message += `• Avg Response Latency: *${
      report.avgResponseDays > 0 ? `${report.avgResponseDays} days` : 'no responses yet'
    }*\n`;
    message += `• Ghosting Rate (>14d): *${report.ghostingRate}%*\n\n`;
    message += `💡 *AI Insights & Strategic Synthesis*:\n`;
    message += `${escapeMarkdown(report.aiInsightsSummary)}`;

    return ctx.reply(message, { parse_mode: 'Markdown' });
  } catch (error: any) {
    console.error('Report command error:', error);
    return ctx.reply('⚠️ Error computing weekly performance report.');
  }
});

// Handler for saving the user's sample SOP style guide
async function handleSaveSopSample(ctx: any, sampleText: string) {
  if (!sampleText) {
    return ctx.reply(
      `✍️ *Sample SOP Style Guide*\n\n` +
        `Usage: \`/sop_sample <paste your writing style or sample SOP text>\`\n` +
        `Or: \`/sop sample <paste your writing style>\`\n\n` +
        `Example: \`/sop_sample Growing up in Lagos, Nigeria, witnessing digital infrastructure break...\``,
      { parse_mode: 'Markdown' }
    );
  }

  try {
    const { data: profile, error: selectErr } = await supabase
      .from('user_profile')
      .select('*')
      .limit(1)
      .maybeSingle();
    if (selectErr) throw selectErr;

    if (profile) {
      const existingParsed = profile.parsed_json || {};
      const { error: updateErr } = await supabase
        .from('user_profile')
        .update({
          parsed_json: { ...existingParsed, sop_sample: sampleText },
          updated_at: new Date().toISOString()
        })
        .eq('id', profile.id);
      if (updateErr) throw updateErr;
    } else {
      const { error: insertErr } = await supabase.from('user_profile').insert({
        full_name: 'Candidate',
        parsed_json: { sop_sample: sampleText }
      });
      if (insertErr) throw insertErr;
    }

    return ctx.reply(
      `✅ *Sample SOP Style Guide Saved!*\n\n` +
        `Gemini AI will now use your authentic personal voice, paragraph structure, and narrative cadence whenever generating Statement of Purpose drafts via \`/sop <school_id>\`.`,
      { parse_mode: 'Markdown' }
    );
  } catch (err: any) {
    console.error('Error saving SOP sample:', err);
    return ctx.reply(
      `⚠️ Error saving SOP sample: ${escapeMarkdown(err.message || 'Database connection error')}`
    );
  }
}

// /sop_sample and /sopsample commands - Store sample SOP style text
bot.command('sop_sample', async (ctx) => {
  const sampleText = ctx.message.text.replace(/^\/sop_sample(@\w+)?(\s+|$)/i, '').trim();
  return handleSaveSopSample(ctx, sampleText);
});

bot.command('sopsample', async (ctx) => {
  const sampleText = ctx.message.text.replace(/^\/sopsample(@\w+)?(\s+|$)/i, '').trim();
  return handleSaveSopSample(ctx, sampleText);
});

// /resume command - view or update the base CV profile
bot.command('resume', async (ctx) => {
  const raw = ctx.message.text.replace(/^\/resume(@\w+)?(\s+|$)/i, '').trim();
  const updateText = raw.replace(/^update\s+/i, '').trim();

  if (!raw) {
    try {
      const profile = await getBaseProfile();
      if (!profile) {
        return ctx.reply(
          '📭 No base profile stored yet. Send:\n`/resume update <paste your CV text>`',
          { parse_mode: 'Markdown' }
        );
      }

      const skills = Array.isArray(profile.skills) && profile.skills.length
        ? profile.skills.join(', ')
        : 'None stored';

      return ctx.reply(
        `👤 *Base CV Profile*\n\n` +
          `• Name: *${escapeMarkdown(profile.full_name)}*\n` +
          `• Headline: ${escapeMarkdown(profile.headline || '—')}\n` +
          `• Email: ${escapeMarkdown(profile.email || '—')}\n` +
          `• Skills: ${escapeMarkdown(skills)}\n` +
          `• Updated: ${profile.updated_at ? new Date(profile.updated_at).toLocaleString() : '—'}\n\n` +
          `📝 *Resume text (truncated)*:\n${escapeMarkdown(
            truncate(profile.raw_resume_text || 'No resume text stored.', 2500)
          )}\n\n` +
          `_Update with_ \`/resume update <text>\` _or paste CV text directly, then send_ \`/resume confirm\`_._`,
        { parse_mode: 'Markdown' }
      );
    } catch (err: any) {
      console.error('Resume view error:', err);
      return ctx.reply('⚠️ Failed to load your base profile.');
    }
  }

  const fieldMatch = raw.match(/^(name|headline)\s+([\s\S]+)$/i);
  if (fieldMatch) {
    const field = fieldMatch[1].toLowerCase() === 'name' ? 'full_name' : 'headline';
    const value = fieldMatch[2].trim().slice(0, 255);
    try {
      const { data: profile, error } = await supabase.from('user_profile').select('id').limit(1).maybeSingle();
      if (error) throw error;
      const { error: writeError } = profile
        ? await supabase
            .from('user_profile')
            .update({ [field]: value, updated_at: new Date().toISOString() })
            .eq('id', profile.id)
        : await supabase
            .from('user_profile')
            .insert({ full_name: field === 'full_name' ? value : 'Candidate', [field]: value });
      if (writeError) throw writeError;
      return ctx.reply(`✅ Profile ${field === 'full_name' ? 'name' : 'headline'} set to: ${escapeMarkdown(value)}`, {
        parse_mode: 'Markdown'
      });
    } catch (err: any) {
      console.error('Resume field update error:', err);
      return ctx.reply(`⚠️ Failed to update profile: ${escapeMarkdown(err.message)}`);
    }
  }

  let newResumeText = updateText;
  if (raw.toLowerCase() === 'confirm') {
    if (!pendingCvPaste || Date.now() - pendingCvPaste.at > PENDING_CV_TTL_MS) {
      pendingCvPaste = null;
      return ctx.reply('⚠️ No pasted CV is waiting. Paste your CV text again, or use `/resume update <text>`.', {
        parse_mode: 'Markdown'
      });
    }
    newResumeText = pendingCvPaste.text;
  }

  if (newResumeText.length < 50) {
    return ctx.reply(
      '⚠️ That looks too short. Usage: `/resume update <paste your full CV text>` (50+ characters).',
      { parse_mode: 'Markdown' }
    );
  }

  try {
    const { data: profile, error } = await supabase
      .from('user_profile')
      .select('id')
      .limit(1)
      .maybeSingle();
    if (error) throw error;

    if (profile) {
      const { error: updateError } = await supabase
        .from('user_profile')
        .update({ raw_resume_text: newResumeText, updated_at: new Date().toISOString() })
        .eq('id', profile.id);
      if (updateError) throw updateError;
    } else {
      const { error: insertError } = await supabase.from('user_profile').insert({
        full_name: 'Candidate',
        raw_resume_text: newResumeText
      });
      if (insertError) throw insertError;
    }

    pendingCvPaste = null;
    return ctx.reply('✅ *Base Resume Updated!* All future AI tailoring and SOP generation will use this baseline.', {
      parse_mode: 'Markdown'
    });
  } catch (err: any) {
    console.error('Resume update error:', err);
    return ctx.reply(`⚠️ Failed to update base profile: ${escapeMarkdown(err.message)}`);
  }
});

// Text message listener for direct CV text pastes. A long message that looks
// like a CV is held, not saved: the user confirms with /resume confirm, so an
// ordinary long message can never silently replace the stored CV.
const PENDING_CV_TTL_MS = 30 * 60 * 1000;
let pendingCvPaste: { text: string; at: number } | null = null;

bot.on('text', async (ctx, next) => {
  const text = ctx.message.text;
  if (text.startsWith('/')) return next();

  const lower = text.toLowerCase();
  if (
    text.length > 100 &&
    (lower.includes('experience') || lower.includes('skills') || lower.includes('education'))
  ) {
    pendingCvPaste = { text, at: Date.now() };
    return ctx.reply(
      `📄 That looks like a CV (${text.length} characters).\n` +
        `Send \`/resume confirm\` within 30 minutes to make it your base CV, or ignore this message to keep the current one.`,
      { parse_mode: 'Markdown' }
    );
  }

  return next();
});

bot.catch((error, ctx) => {
  console.error('Unhandled bot error:', error);
  if (ctx) {
    ctx.reply('⚠️ Something went wrong handling that command. Check the server logs.').catch(() => undefined);
  }
});

let webhookServer: http.Server | null = null;

// Start bot & background sourcing schedulers.
// Telegraf v4 launch() resolves when polling stops, not when it starts, so
// startup work must run in the onLaunch callback (fires after getMe/auth).
bot
  .launch({}, () => {
    console.log('🤖 Telegram Bot successfully launched & connected to Supabase!');

    webhookServer = startOutreachWebhookServer();

    // Run initial sourcing sweeps after startup
    setTimeout(() => {
      runJobSourcingPipeline().catch((err) => console.error('Initial job fetch error:', err));
      runScholarshipSourcingPipeline().catch((err) => console.error('Initial school fetch error:', err));
      checkJobsLiveness().catch((err) => console.error('Initial liveness check error:', err));
      processScheduledOutreach().catch((err) => console.error('Initial outreach dispatch error:', err));
    }, 5000);

    // Periodic 6-hour job sourcing trigger
    const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
    setInterval(() => {
      console.log('⏰ Executing 6-hour scheduled job sourcing sweep...');
      runJobSourcingPipeline().catch((err) => console.error('Scheduled job fetch error:', err));
    }, SIX_HOURS_MS);

    // Periodic 24-hour job liveness check
    const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;
    setInterval(() => {
      console.log('⏰ Executing daily job liveness check...');
      checkJobsLiveness().catch((err) => console.error('Scheduled liveness check error:', err));
    }, TWENTY_FOUR_HOURS_MS);

    // Periodic 24-hour programme metadata refresh (deadlines are preserved)
    setInterval(() => {
      console.log('⏰ Executing daily school metadata refresh...');
      runScholarshipSourcingPipeline().catch((err) =>
        console.error('Scheduled school fetch error:', err)
      );
    }, TWENTY_FOUR_HOURS_MS);

    // Outreach dispatcher: every 5 minutes, respecting the daily cap.
    const FIVE_MINUTES_MS = 5 * 60 * 1000;
    setInterval(() => {
      processScheduledOutreach().catch((err) =>
        console.error('Scheduled outreach dispatch error:', err)
      );
    }, FIVE_MINUTES_MS);
  })
  .catch((err) => {
    console.error('❌ Failed to launch Telegram bot:', err);
    process.exit(1);
  });

// Graceful shutdown
function shutdown(signal: string) {
  bot.stop(signal);
  webhookServer?.close();
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
