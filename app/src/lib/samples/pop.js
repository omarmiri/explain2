import { day, humanDates, monthOf, shift } from './util';

/*
 * The first sample: a patient onboarding portal. Technical tickets about
 * sign-in, integrations and an outage, the Confluence pages that explain
 * them, and a weekly status page with two planted mismatches.
 */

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

export const POP = {
  id: 'pop',
  name: 'Patient Onboarding Portal',
  projectKey: 'POP',
  projectName: 'Patient Onboarding Portal',
  spaceKey: 'POP',
  spaceName: 'Patient Onboarding Portal',
  stateKey: 'sample:state', // the first sample's key, kept so existing installs keep their state
  versions: [
    { name: 'Release 2.4', offset: 21, description: 'Spring intake release' },
    { name: 'Release 2.5', offset: 49, description: 'Follow-up release' },
  ],
  issues: ISSUES,
  // The weekly status page says sign-in has nothing blocking it; Jira says
  // the certificate renewal blocks it. That is one of the planted mismatches.
  blocks: [['cert', 'auth']],
  pages,
  statusTitle: 'Patient portal — weekly status',
  statusIssues: ['auth', 'redis', 'eligibility', 'webhooks'],
  statusPage,
  lead: 'auth',
  pitch: 'A small patient-portal project: technical tickets about sign-in, integrations and an outage, plus the Confluence pages that explain why they matter.',
  pageName: 'weekly status page',
};
