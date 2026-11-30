// Dashboard logic. Kept out of index.html so the Content-Security-Policy
// (dashboard/nginx.conf) can forbid inline scripts.
const config = window.__PIPELINE_CONFIG__ || {};
const configError = document.getElementById('config-error');

function showConfigError(message) {
  configError.textContent = message;
  configError.classList.add('visible');
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function starsFor(score) {
  if (score == null) return 'Unscored';
  const value = Math.min(5, Math.max(1, Math.round(Number(score) || 1)));
  return '⭐'.repeat(value);
}

function formatDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
}

let supabaseClient = null;
const url = String(config.supabaseUrl || '');
const key = String(config.supabaseAnonKey || '');
const hasPlaceholder = !url || !key || /YOUR_|your-project|example\.com/i.test(url + key);

if (typeof supabase === 'undefined') {
  showConfigError('vendor/supabase.js failed to load. In Docker it is added by the image build; locally run `npm run dashboard:vendor`.');
} else if (hasPlaceholder || !/^https:\/\/.+\.supabase\.co\/?$/.test(url)) {
  showConfigError('Dashboard is not configured. Create dashboard/config.js (local) or set SUPABASE_URL and SUPABASE_ANON_KEY for the dashboard container.');
} else {
  supabaseClient = supabase.createClient(url, key);
}

const loginForm = document.getElementById('login-form');
const appRoot = document.getElementById('app');
const refreshButton = document.getElementById('refresh-btn');
const signoutButton = document.getElementById('signout-btn');

// The anon key reads nothing (migration 003): every query needs a signed-in
// user who is listed in dashboard_owners.
function showSignedOut() {
  appRoot.hidden = true;
  refreshButton.hidden = true;
  signoutButton.hidden = true;
  loginForm.hidden = false;
  document.getElementById('last-refresh').textContent = 'signed out';
}

async function showSignedIn() {
  const { data: isOwner, error } = await supabaseClient.rpc('is_owner');
  if (error || isOwner !== true) {
    showSignedOut();
    showConfigError(
      error
        ? 'Could not verify access: ' + error.message + ' (has supabase/migrations/003_private_dashboard.sql been run?)'
        : 'Signed in, but this account is not in dashboard_owners. Add its user ID in Supabase.'
    );
    return;
  }
  loginForm.hidden = true;
  appRoot.hidden = false;
  refreshButton.hidden = false;
  signoutButton.hidden = false;
  await refreshData();
}

loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!supabaseClient) return;
  const submit = document.getElementById('login-submit');
  submit.disabled = true;
  configError.classList.remove('visible');
  const { error } = await supabaseClient.auth.signInWithPassword({
    email: document.getElementById('login-email').value.trim(),
    password: document.getElementById('login-password').value
  });
  submit.disabled = false;
  document.getElementById('login-password').value = '';
  if (error) {
    showConfigError('Sign-in failed: ' + error.message);
    return;
  }
  await showSignedIn();
});

signoutButton.addEventListener('click', async () => {
  await supabaseClient.auth.signOut();
  showSignedOut();
});

function showTab(tabName, button) {
  document.querySelectorAll('.tab-btn[data-tab]').forEach((element) => element.classList.remove('active'));
  if (button) button.classList.add('active');

  document.getElementById('tab-kanban').style.display = tabName === 'kanban' ? 'grid' : 'none';
  document.getElementById('tab-schools').style.display = tabName === 'schools' ? 'block' : 'none';
  document.getElementById('tab-outreach').style.display = tabName === 'outreach' ? 'block' : 'none';
}

document.querySelectorAll('.tab-btn[data-tab]').forEach((button) => {
  button.addEventListener('click', () => showTab(button.dataset.tab, button));
});
refreshButton.addEventListener('click', refreshData);

async function refreshData() {
  if (!supabaseClient) return;

  configError.classList.remove('visible');
  const [jobsResult, appsResult, programmesResult, outreachResult] = await Promise.all([
    supabaseClient.from('jobs').select('*').order('created_at', { ascending: false }),
    supabaseClient.from('dashboard_applications').select('*'),
    supabaseClient.from('programmes').select('*'),
    supabaseClient.from('dashboard_outreach').select('*').order('send_at', { ascending: true })
  ]);

  const errors = [jobsResult.error, appsResult.error, programmesResult.error, outreachResult.error]
    .filter(Boolean)
    .map((error) => error.message);

  if (errors.length) {
    showConfigError('Some data could not be loaded: ' + errors.join(' · '));
  }

  if (jobsResult.data) renderKanban(jobsResult.data, appsResult.data || []);
  if (programmesResult.data) renderSchools(programmesResult.data);
  if (outreachResult.data) renderOutreach(outreachResult.data);

  document.getElementById('last-refresh').textContent = 'updated ' + new Date().toLocaleTimeString();
}

function renderKanban(jobs, applications) {
  const applicationByJob = new Map();
  applications.forEach((application) => {
    if (application.job_id) applicationByJob.set(application.job_id, application);
  });

  const columns = {
    planning: document.getElementById('col-planning'),
    applied: document.getElementById('col-applied'),
    interview: document.getElementById('col-interview'),
    offer: document.getElementById('col-offer')
  };

  Object.values(columns).forEach((column) => { column.innerHTML = ''; });

  const counts = { planning: 0, applied: 0, interview: 0, offer: 0 };
  let openJobs = 0;

  jobs.forEach((job) => {
    if (job.status === 'open') openJobs++;

    const application = applicationByJob.get(job.id);
    const status = application?.status || (job.status === 'closed' ? 'closed' : 'planning');
    let columnKey = 'planning';

    if (status === 'applied') columnKey = 'applied';
    else if (status === 'interview') columnKey = 'interview';
    else if (['offer', 'rejected', 'no_response', 'closed'].includes(status)) columnKey = 'offer';
    else if (job.status === 'closed') columnKey = 'offer';

    counts[columnKey]++;

    const card = document.createElement('div');
    card.className = 'job-card';
    card.innerHTML = `
      <h4>${escapeHtml(job.title)}</h4>
      <div class="job-company">${escapeHtml(job.company)} • ${escapeHtml(job.location)}</div>
      <div class="job-meta">${starsFor(job.match_score)} ${job.is_remote ? '· Remote' : ''} ${application ? '· ' + escapeHtml(application.status) : ''}</div>
      ${job.skill_gaps && job.skill_gaps.length ? `<div class="job-meta">⚠️ Gaps: ${escapeHtml(job.skill_gaps.join(', '))}</div>` : ''}
      ${job.fit_summary ? `<div class="job-meta">${escapeHtml(job.fit_summary)}</div>` : ''}
      <div class="tags">${(job.tech_stack_tags || []).map((tag) => `<span class="tag">${escapeHtml(tag)}</span>`).join('')}</div>
      <a href="${escapeHtml(job.job_url)}" target="_blank" rel="noopener noreferrer" style="color: var(--blue); font-size: 12px; margin-top: 8px; display: inline-block;">View Job →</a>
    `;
    columns[columnKey].appendChild(card);
  });

  document.getElementById('stat-jobs').textContent = openJobs;
  const applicationsSent = applications.filter((application) =>
    ['applied', 'interview', 'offer', 'rejected', 'no_response'].includes(application.status)
  ).length;
  document.getElementById('stat-applied').textContent = applicationsSent;
  document.getElementById('stat-interviews').textContent = applications.filter(
    (application) => application.status === 'interview'
  ).length;
  document.getElementById('count-planning').textContent = counts.planning;
  document.getElementById('count-applied').textContent = counts.applied;
  document.getElementById('count-interview').textContent = counts.interview;
  document.getElementById('count-offer').textContent = counts.offer;
}

function renderSchools(programmes) {
  document.getElementById('stat-schools').textContent = programmes.length;
  const tbody = document.getElementById('schools-table-body');

  if (!programmes.length) {
    tbody.innerHTML = '<tr><td colspan="5" style="text-align: center; color: #8b949e;">No programmes stored yet. Run /fetch_schools in Telegram.</td></tr>';
    return;
  }

  tbody.innerHTML = programmes.map((programme) => `
    <tr>
      <td><strong>${escapeHtml(programme.name)}</strong><br><span class="muted">${escapeHtml(programme.university)}</span></td>
      <td>${escapeHtml(programme.country)}</td>
      <td>${escapeHtml(programme.field)}</td>
      <td><span class="badge ${programme.is_fully_funded ? 'badge-success' : 'badge-info'}">${escapeHtml(programme.is_fully_funded ? 'Fully Funded' : programme.tuition_fee || 'Tuition Applies')}</span></td>
      <td><a href="${escapeHtml(programme.main_link)}" target="_blank" rel="noopener noreferrer" style="color: var(--blue);">Apply Portal ↗</a></td>
    </tr>
  `).join('');
}

function renderOutreach(outreachList) {
  const tbody = document.getElementById('outreach-table-body');

  if (!outreachList.length) {
    tbody.innerHTML = '<tr><td colspan="6" style="text-align: center; color: #8b949e;">No cold emails scheduled yet. Use /outreach in Telegram.</td></tr>';
    return;
  }

  tbody.innerHTML = outreachList.map((item) => `
    <tr>
      <td><strong>${escapeHtml(item.company || 'Company')}</strong><br><span class="muted">${escapeHtml(item.recruiter_name || '')}</span></td>
      <td><span class="tag">${escapeHtml(item.channel || 'email')}</span></td>
      <td>${escapeHtml(item.subject || 'No subject')}</td>
      <td><span class="badge badge-info">${escapeHtml(item.status || 'unknown')}</span></td>
      <td>Stage ${escapeHtml(item.follow_up_sequence_id || 1)}</td>
      <td>${formatDate(item.send_at)}</td>
    </tr>
  `).join('');
}

// Restore a saved session (supabase-js keeps it in localStorage), and
// follow sign-outs or expired sessions from other tabs.
if (supabaseClient) {
  supabaseClient.auth.getSession().then(({ data }) => {
    if (data.session) showSignedIn();
    else showSignedOut();
  });
  supabaseClient.auth.onAuthStateChange((event) => {
    if (event === 'SIGNED_OUT') showSignedOut();
  });
}
