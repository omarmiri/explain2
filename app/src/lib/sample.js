import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { isJiraAdmin } from './access';
import { getIssueRaw, getSiteUrl } from './context';
import { computeAnchors } from './anchors';
import { humanDates } from './dates';
import { allStatements } from './ledger';
import { allWatched, unwatch } from './pages';

/**
 * "Load explain2 sample project" — so judges and new users can try explain2 in two
 * minutes on any site. Creates (or reuses) a Jira project and a Confluence space
 * with realistic, deliberately technical content.
 *
 * Runs as the app, and only for Jira administrators (checked explicitly). Split into steps so each call stays under the resolver time limit.
 * Every step is idempotent: re-running reuses what already exists.
 */

export const PROJECT_KEY = 'POP';
const PROJECT_NAME = 'Patient Onboarding Portal';
const SPACE_KEY = 'POP';
const SPACE_NAME = 'Patient Onboarding Portal';
const STATE_KEY = 'sample:state';

const day = (offset) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
};

const json = { Accept: 'application/json', 'Content-Type': 'application/json' };

async function jira(path, options = {}) {
  const res = await api.asApp().requestJira(path, { headers: json, ...options });
  const body = res.status === 204 ? null : await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, body };
}

async function confluence(path, options = {}) {
  const res = await api.asApp().requestConfluence(path, { headers: json, ...options });
  const body = res.status === 204 ? null : await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, body };
}

const errText = (r) => JSON.stringify(r.body?.errors || r.body?.errorMessages || r.body?.message || r.body || r.status).slice(0, 300);

export async function getSampleState() {
  return (await kvs.get(STATE_KEY)) || null;
}

/* ── Step 1: project and releases ─────────────────────────────────────────── */

async function stepProject(accountId) {
  let project = await jira(route`/rest/api/3/project/${PROJECT_KEY}`);
  if (!project.ok) {
    const created = await jira(route`/rest/api/3/project`, {
      method: 'POST',
      body: JSON.stringify({
        key: PROJECT_KEY,
        name: PROJECT_NAME,
        projectTypeKey: 'software',
        projectTemplateKey: 'com.pyxis.greenhopper.jira:gh-simplified-scrum-classic',
        leadAccountId: accountId,
        assigneeType: 'UNASSIGNED',
        description: 'Sample project created by explain2. Safe to delete.',
      }),
    });
    if (!created.ok) {
      throw new Error(
        `Could not create the Jira project ${PROJECT_KEY} (HTTP ${created.status}). Creating projects needs Jira admin rights. ${errText(created)}`
      );
    }
    project = await jira(route`/rest/api/3/project/${PROJECT_KEY}`);
  } else if (project.body?.name !== PROJECT_NAME) {
    throw new Error(`A different project already uses the key ${PROJECT_KEY} ("${project.body?.name}"). Rename it or remove it, then try again.`);
  }

  const versions = [
    { name: 'Release 2.4', releaseDate: day(21), description: 'Spring intake release' },
    { name: 'Release 2.5', releaseDate: day(49), description: 'Follow-up release' },
  ];
  const existing = (project.body?.versions || []).map((v) => v.name);
  for (const v of versions) {
    if (existing.includes(v.name)) continue;
    const r = await jira(route`/rest/api/3/version`, {
      method: 'POST',
      body: JSON.stringify({ ...v, projectId: project.body.id }),
    });
    if (!r.ok) throw new Error(`Could not create version ${v.name}: ${errText(r)}`);
  }
  return { projectKey: PROJECT_KEY };
}

/* ── Step 2: issues ───────────────────────────────────────────────────────── */

const ISSUES = [
  {
    id: 'epic',
    type: 'Epic',
    summary: 'Patient onboarding portal v2',
    priority: 'High',
    due: 35,
    description:
      'Rebuild the patient onboarding flow for the spring intake.\n\n' +
      '* Self-service registration with SSO (replacing the legacy password form)\n' +
      '* Insurance eligibility check during sign-up\n' +
      '* Real-time profile sync to the clinic EHR\n\n' +
      'See the goals page in the Patient Onboarding Portal Confluence space.',
  },
  {
    id: 'auth',
    type: 'Story',
    parent: 'epic',
    summary: 'Implement OAuth2 auth-code + PKCE with refresh-token rotation for patient portal SSO',
    priority: 'High',
    due: 18,
    version: 'Release 2.4',
    status: 'In Progress',
    description:
      'Replace the implicit grant in the patient portal SPA with authorization code + PKCE (S256) against the Okta tenant.\n\n' +
      '*Scope*\n' +
      '* BFF pattern: tokens held server-side; browser gets an HttpOnly, SameSite=Strict session cookie\n' +
      '* Access token TTL 15m; refresh tokens rotated on every use with reuse detection (revoke family on replay)\n' +
      '* Migrate ~38k active sessions; force re-auth only for sessions older than 30 days\n' +
      '* Feature flag: auth.pkce.enabled (staged rollout 10% → 50% → 100%)\n\n' +
      '*Acceptance criteria*\n' +
      '* No tokens in localStorage or URL fragments\n' +
      '* Silent refresh works across tabs; p95 login < 2.5s\n' +
      '* Pen-test finding SEC-12 closed',
    comment: 'PKCE flow merged behind auth.pkce.enabled. Refresh-token rotation is in review; reuse-detection needs the new JWKS endpoint.',
  },
  {
    id: 'webhooks',
    type: 'Story',
    parent: 'epic',
    summary: 'Migrate patient-profile sync from 60s REST polling to EHR webhook events',
    priority: 'Medium',
    due: 30,
    version: 'Release 2.4',
    description:
      'Subscribe to Patient.update FHIR subscription (rest-hook) from the EHR instead of polling /Patient every 60s.\n' +
      'Idempotent consumer keyed on meta.versionId; DLQ after 5 retries; backfill job for missed events.',
  },
  {
    id: 'eligibility',
    type: 'Story',
    parent: 'epic',
    summary: 'Insurance eligibility check via clearinghouse X12 270/271 during registration',
    priority: 'Medium',
    due: 25,
    version: 'Release 2.4',
    status: 'In Progress',
    description:
      'Call the clearinghouse real-time 270 eligibility inquiry at registration; parse 271 response for active coverage and copay.\n' +
      'Timeout 4s with async fallback; never block registration on clearinghouse errors.',
  },
  {
    id: 'redis',
    type: 'Bug',
    parent: 'epic',
    summary: 'Intermittent 503 on /register under load — Redis connection pool exhaustion',
    priority: 'High',
    due: 10,
    version: 'Release 2.4',
    status: 'In Progress',
    description:
      'During load test at 400 rps, /register returns 503 for ~3% of requests. Root cause: Redis client pool (max 50) exhausted because session writes hold connections during the EHR call.\n' +
      'Fix: release connection before the outbound call; raise pool to 200; add circuit breaker.',
  },
  {
    id: 'cert',
    type: 'Task',
    summary: 'Renew IdP signing certificate and publish new JWKS endpoint',
    priority: 'High',
    due: 12,
    description:
      'Current Okta signing key expires soon. Generate new key pair, publish to /.well-known/jwks.json, dual-sign for 7 days, then retire old kid.\n' +
      'Needs security team sign-off and a change window.',
  },
];

async function createIssue(spec, keys, typeIds) {
  const fields = {
    project: { key: PROJECT_KEY },
    issuetype: typeIds[spec.type] ? { id: typeIds[spec.type] } : { name: spec.type },
    summary: spec.summary,
    description: spec.description,
  };
  if (spec.parent) fields.parent = { key: keys[spec.parent] };
  const optional = {
    priority: spec.priority ? { name: spec.priority } : undefined,
    duedate: spec.due != null ? day(spec.due) : undefined,
    fixVersions: spec.version ? [{ name: spec.version }] : undefined,
  };

  // Try everything at once; if the create screen lacks a field, fall back to
  // a minimal create followed by per-field edits (ignoring fields that cannot be set).
  let r = await jira(route`/rest/api/2/issue`, {
    method: 'POST',
    body: JSON.stringify({ fields: { ...fields, ...Object.fromEntries(Object.entries(optional).filter(([, v]) => v)) } }),
  });
  if (!r.ok) {
    r = await jira(route`/rest/api/2/issue`, { method: 'POST', body: JSON.stringify({ fields }) });
    if (!r.ok) throw new Error(`Could not create "${spec.summary}": ${errText(r)}`);
    for (const [name, value] of Object.entries(optional)) {
      if (!value) continue;
      await jira(route`/rest/api/2/issue/${r.body.key}`, { method: 'PUT', body: JSON.stringify({ fields: { [name]: value } }) });
    }
  }
  return r.body.key;
}

async function stepIssues() {
  const state = (await getSampleState()) || {};
  const keys = { ...(state.issues || {}) };

  const meta = await jira(route`/rest/api/3/issue/createmeta/${PROJECT_KEY}/issuetypes`);
  const typeIds = Object.fromEntries(((meta.body?.issueTypes || meta.body?.values) || []).map((t) => [t.name, t.id]));

  for (const spec of ISSUES) {
    if (keys[spec.id]) continue; // already created in an earlier run
    keys[spec.id] = await createIssue(spec, keys, typeIds);
    await kvs.set(STATE_KEY, { ...state, issues: keys }); // save progress as we go
  }
  return { issues: keys };
}

/* ── Step 3: workflow states and comments ─────────────────────────────────── */

async function stepWorkflow() {
  const state = await getSampleState();
  const keys = state?.issues || {};
  for (const spec of ISSUES) {
    const key = keys[spec.id];
    if (!key) continue;
    if (spec.status) {
      const t = await jira(route`/rest/api/3/issue/${key}/transitions`);
      const match = (t.body?.transitions || []).find((x) => x.to?.name === spec.status || x.name === spec.status);
      if (match) {
        await jira(route`/rest/api/3/issue/${key}/transitions`, { method: 'POST', body: JSON.stringify({ transition: { id: match.id } }) });
      }
    }
    if (spec.comment && !state.commented?.includes(spec.id)) {
      await jira(route`/rest/api/2/issue/${key}/comment`, { method: 'POST', body: JSON.stringify({ body: spec.comment }) });
      state.commented = [...(state.commented || []), spec.id];
    }
  }
  // The weekly status page says sign-in has nothing blocking it; Jira says
  // the certificate renewal blocks it. That is one of the planted mismatches.
  if (keys.auth && keys.cert) await ensureBlocks(keys.cert, keys.auth);
  await kvs.set(STATE_KEY, state);
  return { done: true };
}

/** `blocker` blocks `blocked`, once. */
async function ensureBlocks(blocker, blocked) {
  // On the blocked issue, the link shows the blocker as its inwardIssue ("is blocked by").
  const links = async () => (await jira(route`/rest/api/3/issue/${blocked}?fields=issuelinks`)).body?.fields?.issuelinks || [];
  const right = (l) => l.type?.name === 'Blocks' && l.inwardIssue?.key === blocker;
  const wrong = (l) => l.type?.name === 'Blocks' && l.outwardIssue?.key === blocker;
  const before = await links();
  if (before.some(right)) return;
  const had = new Set(before.map((l) => l.id));
  const post = (inward, outward) =>
    jira(route`/rest/api/3/issueLink`, { method: 'POST', body: JSON.stringify({ type: { name: 'Blocks' }, inwardIssue: { key: inward }, outwardIssue: { key: outward } }) });
  await post(blocked, blocker);
  // Jira's POST naming is easy to read backwards: check, and swap if it came out reversed.
  const reversed = (await links()).find((l) => wrong(l) && !had.has(l.id)); // only the one we just made
  if (reversed) {
    await jira(route`/rest/api/3/issueLink/${reversed.id}`, { method: 'DELETE' });
    await post(blocker, blocked);
  }
}

/* ── Reset: back to how a fresh install looks ─────────────────────────────── */

/**
 * Puts the sample back to its starting point so a demo starts clean:
 * ticket dates, releases and statuses as first created (dates relative to
 * today); explain2's own published comments on the sample tickets and pages
 * removed (the sample's seed comments and anyone else's are kept); the ledger
 * and watched sample pages cleared; the space description up to date. The
 * later steps then rewrite the status page and watch it again.
 */
async function stepReset() {
  const state = await getSampleState();
  const keys = state?.issues || {};
  const sampleKeys = new Set(Object.values(keys));
  const me = (await jira(route`/rest/api/3/myself`)).body?.accountId; // the app's own account
  const seeds = new Set(ISSUES.map((i) => i.comment).filter(Boolean));
  const report = { tickets: 0, comments: 0, pageComments: 0, updates: 0, pages: 0 };

  // Releases: unreleased, dates relative to today.
  const project = await jira(route`/rest/api/3/project/${PROJECT_KEY}`);
  const dates = { 'Release 2.4': day(21), 'Release 2.5': day(49) };
  for (const v of project.body?.versions || []) {
    if (!dates[v.name]) continue;
    await jira(route`/rest/api/3/version/${v.id}`, { method: 'PUT', body: JSON.stringify({ released: false, releaseDate: dates[v.name] }) });
  }

  for (const spec of ISSUES) {
    const key = keys[spec.id];
    if (!key) continue;
    const fields = { duedate: spec.due != null ? day(spec.due) : null, fixVersions: spec.version ? [{ name: spec.version }] : [] };
    const r = await jira(route`/rest/api/2/issue/${key}`, { method: 'PUT', body: JSON.stringify({ fields }) });
    if (r.ok) report.tickets++;
    const want = spec.status || 'To Do';
    const t = await jira(route`/rest/api/3/issue/${key}/transitions`);
    const now = (await jira(route`/rest/api/3/issue/${key}?fields=status`)).body?.fields?.status?.name;
    const match = now !== want && (t.body?.transitions || []).find((x) => x.to?.name === want || x.name === want);
    if (match) await jira(route`/rest/api/3/issue/${key}/transitions`, { method: 'POST', body: JSON.stringify({ transition: { id: match.id } }) });

    // explain2's published updates and corrections; never the seed comments or anyone else's.
    const comments = await jira(route`/rest/api/2/issue/${key}/comment?maxResults=100`);
    for (const c of comments.body?.comments || []) {
      if (!me || c.author?.accountId !== me || seeds.has(String(c.body || '').trim())) continue;
      const d = await jira(route`/rest/api/2/issue/${key}/comment/${c.id}`, { method: 'DELETE' });
      if (d.ok) report.comments++;
    }
  }

  // The ledger of published updates for the sample tickets.
  for (const st of await allStatements()) {
    if (!sampleKeys.has(st.issueKey)) continue;
    await kvs.delete(`stmt:${st.id}`);
    report.updates++;
  }

  // Watched pages about the sample, and explain2's comments on them.
  for (const p of await allWatched()) {
    if (!(p.issueKeys || []).length || !p.issueKeys.every((k) => sampleKeys.has(k))) continue;
    const fc = await confluence(route`/wiki/api/v2/pages/${p.pageId}/footer-comments?limit=100`);
    for (const c of fc.body?.results || []) {
      if (!me || c.version?.authorId !== me) continue;
      const d = await confluence(route`/wiki/rest/api/content/${c.id}`, { method: 'DELETE' });
      if (d.ok) report.pageComments++;
      else console.log(`reset: page comment ${c.id} not removed (HTTP ${d.status})`);
    }
    await unwatch(p.pageId);
    report.pages++;
  }

  // Space description from before the rename.
  const space = await confluence(route`/wiki/rest/api/space/${SPACE_KEY}`);
  if (space.ok) {
    const r = await confluence(route`/wiki/rest/api/space/${SPACE_KEY}`, {
      method: 'PUT',
      body: JSON.stringify({ name: SPACE_NAME, description: { plain: { value: 'Sample space created by explain2.', representation: 'plain' } } }),
    });
    if (!r.ok) console.log(`reset: space description not updated (HTTP ${r.status})`);
  }

  console.log('sample reset', JSON.stringify(report));
  return report;
}

/* ── Step 4: Confluence space and pages ───────────────────────────────────── */

function pages(keys) {
  return [
    {
      title: 'Patient onboarding portal v2 — goals',
      body: `<h2>Why we are doing this</h2>
<p>Epic: ${keys.epic}. New-patient registration takes about 20 minutes today and is the second most common reason patients call the front desk. Goal: registration in under 5 minutes, before the spring intake.</p>
<h2>Success measures</h2>
<ul><li>Median registration time under 5 minutes</li><li>Front-desk calls about registration down 40%</li><li>Login-related support tickets down by half</li></ul>
<h2>Scope</h2>
<ul><li>Single sign-on for patients (${keys.auth})</li><li>Insurance eligibility check at sign-up (${keys.eligibility})</li><li>Profile changes reach the clinic system in real time (${keys.webhooks})</li></ul>
<p>Release 2.4 is the spring intake release. Marketing has announced the new portal for that release.</p>`,
    },
    {
      title: 'Patient portal authentication architecture',
      body: `<h2>Summary</h2>
<p>The patient portal currently uses the OAuth2 implicit grant, which puts access tokens in the browser. The Q3 penetration test (finding SEC-12) rated this high risk: a stolen token gives access to a patient's records.</p>
<p>${keys.auth} replaces it with authorization code + PKCE and a backend-for-frontend, so tokens never reach the browser. Refresh tokens are rotated on every use; if an old one is replayed, the whole session is revoked.</p>
<h2>Why it matters</h2>
<p>Login problems were 31% of patient-portal support tickets in Q3, mostly from expired sessions on mobile. With rotation, patients can stay signed in for up to 30 days safely, instead of re-entering their password every day.</p>
<h2>Dependencies</h2>
<p>Reuse detection depends on the new signing key and JWKS endpoint (${keys.cert}). Rollout is staged behind a feature flag.</p>`,
    },
    {
      title: 'Engineering glossary',
      body: `<ul>
<li><strong>PKCE</strong> — a safer way for apps to log users in without exposing secrets in the browser.</li>
<li><strong>Refresh token</strong> — a long-lived pass the system uses to get new short-lived access without asking the user to log in again.</li>
<li><strong>JWKS</strong> — the public list of keys other systems use to check that a login token is genuine.</li>
<li><strong>Webhook</strong> — one system notifying another the moment something changes, instead of the other asking every minute.</li>
<li><strong>Connection pool</strong> — a fixed set of open connections to a database that requests share; if all are busy, new requests fail.</li>
</ul>`,
    },
  ];
}

async function stepConfluence() {
  const state = await getSampleState();
  const keys = state?.issues;
  if (!keys?.auth) throw new Error('Create the Jira issues first.');

  // Confluence REST v2 (the v1 space endpoints are retired).
  const existing = await confluence(route`/wiki/api/v2/spaces?keys=${SPACE_KEY}`);
  let spaceId = existing.body?.results?.[0]?.id;
  if (!spaceId) {
    const created = await confluence(route`/wiki/api/v2/spaces`, {
      method: 'POST',
      body: JSON.stringify({ key: SPACE_KEY, name: SPACE_NAME, description: { value: 'Sample space created by explain2.', representation: 'plain' } }),
    });
    if (!created.ok) throw new Error(`Could not create the Confluence space ${SPACE_KEY}: ${errText(created)}`);
    spaceId = created.body?.id;
  }

  const urls = [];
  for (const p of pages(keys)) {
    const found = await confluence(route`/wiki/api/v2/pages?space-id=${spaceId}&title=${p.title}`);
    if (found.body?.results?.length) {
      urls.push(found.body.results[0]._links?.webui);
      continue;
    }
    const r = await confluence(route`/wiki/api/v2/pages`, {
      method: 'POST',
      body: JSON.stringify({ spaceId, status: 'current', title: p.title, body: { representation: 'storage', value: p.body } }),
    });
    if (!r.ok) throw new Error(`Could not create page "${p.title}": ${errText(r)}`);
    urls.push(r.body?._links?.webui);
  }
  await kvs.set(STATE_KEY, { ...state, spaceKey: SPACE_KEY, loadedAt: new Date().toISOString() });
  return { spaceKey: SPACE_KEY };
}

/* ── Step 5: a weekly status page for explain2 to watch ───────────────────── */

export const STATUS_TITLE = 'Patient portal — weekly status';

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthOf = (iso) => (iso ? `${MONTH_NAMES[+iso.slice(5, 7) - 1]} ${iso.slice(0, 4)}` : 'later this year');
const shift = (iso, days) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

/**
 * Written from the tickets as they are now, so most statements match Jira.
 * Two deliberately do not: the outage fix is called done (Jira still has it
 * in progress), and sign-in is said to have no blockers. A few decoys (an old
 * plan, a meeting date, a pen-test finding id) must not become claims.
 */
function statusPage(site, keys, t) {
  const link = (k) => `<a href="${site}/browse/${k}">${k}</a>`;
  const auth = t[keys.auth];
  const elig = t[keys.eligibility];
  const hooks = t[keys.webhooks];
  const authDue = auth.dueDate || day(18);
  return `<p><em>Shared with the clinic operations leads every Friday.</em></p>
<h2>Headlines</h2>
<ul>
<li>Patient sign-in (${link(keys.auth)}) is in progress and on track to finish on ${humanDates(authDue)}. It ships in ${auth.fixVersions[0] || 'Release 2.4'}. Nothing is blocking it.</li>
<li>The fix for registration errors under heavy load (${link(keys.redis)}) is done.</li>
<li>The insurance check at sign-up (${link(keys.eligibility)}) is due in ${monthOf(elig.dueDate)}.</li>
<li>Real-time profile updates (${keys.webhooks}) ship in ${hooks.fixVersions[0] || 'Release 2.4'}.</li>
</ul>
<h2>Background</h2>
<p>We originally planned sign-in for ${humanDates(shift(authDue, -14))}, before the security review added work.</p>
<p>Pen-test finding SEC-12 must be closed before launch. The steering group next meets on ${humanDates(day(9))}.</p>
<p>Goal for the spring intake: registration in under 5 minutes.</p>`;
}

async function stepStatusPage() {
  const state = await getSampleState();
  const keys = state?.issues;
  if (!keys?.auth) throw new Error('Create the Jira issues first.');
  const facts = {};
  const site = await getSiteUrl();
  for (const id of ['auth', 'redis', 'eligibility', 'webhooks']) {
    const raw = await getIssueRaw(keys[id]);
    facts[keys[id]] = computeAnchors(raw);
  }
  const body = statusPage(site, keys, facts);

  const space = await confluence(route`/wiki/api/v2/spaces?keys=${SPACE_KEY}`);
  const spaceId = space.body?.results?.[0]?.id;
  if (!spaceId) throw new Error('Create the Confluence space first.');
  const found = await confluence(route`/wiki/api/v2/pages?space-id=${spaceId}&title=${STATUS_TITLE}&body-format=storage`);
  const existing = found.body?.results?.[0];
  let pageId;
  if (existing) {
    // Reset: write the page again from today's ticket facts.
    const current = await confluence(route`/wiki/api/v2/pages/${existing.id}`);
    const r = await confluence(route`/wiki/api/v2/pages/${existing.id}`, {
      method: 'PUT',
      body: JSON.stringify({
        id: existing.id,
        status: 'current',
        title: STATUS_TITLE,
        body: { representation: 'storage', value: body },
        version: { number: (current.body?.version?.number || 1) + 1, message: 'Reset by the explain2 sample' },
      }),
    });
    if (!r.ok) throw new Error(`Could not reset "${STATUS_TITLE}": ${errText(r)}`);
    pageId = existing.id;
  } else {
    const r = await confluence(route`/wiki/api/v2/pages`, {
      method: 'POST',
      body: JSON.stringify({ spaceId, status: 'current', title: STATUS_TITLE, body: { representation: 'storage', value: body } }),
    });
    if (!r.ok) throw new Error(`Could not create page "${STATUS_TITLE}": ${errText(r)}`);
    pageId = r.body?.id;
  }
  await kvs.set(STATE_KEY, { ...state, statusPageId: String(pageId) });
  return { statusPageId: String(pageId) };
}

export async function runSampleStep(step, accountId) {
  if (!(await isJiraAdmin(accountId))) throw new Error('Only Jira administrators can load the sample project.');
  switch (step) {
    case 'reset':
      return stepReset();
    case 'project':
      return stepProject(accountId);
    case 'issues':
      return stepIssues();
    case 'workflow':
      return stepWorkflow();
    case 'confluence':
      return stepConfluence();
    case 'status':
      return stepStatusPage();
    default:
      throw new Error(`Unknown step ${step}`);
  }
}
