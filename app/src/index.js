import Resolver from '@forge/resolver';
import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { Queue } from '@forge/events';
import { translateIssue, prepareTranslation, runTranslation, draftCorrection } from './lib/translate';
import { AUDIENCES } from './lib/audiences';
import { computeAnchors, diffAnchors, healthOf } from './lib/anchors';
import { saveStatement, getStatement, putStatement, statementsForIssue, allStatements, refreshStatement } from './lib/ledger';
import { translationToAdf, correctionToAdf, postComment } from './lib/publish';
import { getIssueRaw } from './lib/context';
import { humanDates } from './lib/dates';
import { assertBudget, getUsage } from './lib/usage';
import { browsableIssueIds, assertCanBrowse, canComment } from './lib/access';
import { runSampleStep, getSampleState } from './lib/sample';

/*
 * Slow model calls run in an async consumer (long timeout). Resolvers do the
 * user-scoped reads, queue a job, and the UI polls getJob.
 */
const jobQueue = new Queue({ key: 'muggle-translate' });

const newJobId = (prefix) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

async function startJob(kind, accountId, input) {
  await assertBudget(); // refuse early, before queueing, once today's AI budget is spent
  const jobId = newJobId(kind);
  await kvs.set(`job:${jobId}`, { status: 'running', kind, accountId, at: Date.now() });
  await jobQueue.push({ body: { jobId, kind, accountId, input } });
  return { jobId };
}

/** Reads a finished job, only for the user who started it. */
async function readJob(jobId, accountId) {
  const job = await kvs.get(`job:${jobId}`);
  if (!job || job.accountId !== accountId) return null;
  return job;
}

/** Current anchors for issues the given user can see, keyed by issue id. */
async function visibleAnchors(issueIds, accountId) {
  const out = {};
  const allowed = await browsableIssueIds(accountId, issueIds);
  const ids = [...allowed];
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100);
    const res = await api.asApp().requestJira(route`/rest/api/3/search/jql`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jql: `id in (${batch.join(',')})`,
        fields: ['summary', 'status', 'priority', 'duedate', 'fixVersions', 'assignee', 'issuelinks'],
        maxResults: 100,
      }),
    });
    if (!res.ok) continue;
    const data = await res.json();
    for (const issue of data.issues || []) {
      out[issue.id] = { key: issue.key, summary: issue.fields?.summary, anchors: computeAnchors(issue) };
    }
  }
  return out;
}

/* ═══ Issue panel ═══════════════════════════════════════════════════════════ */

const panel = new Resolver();

panel.define('getAudiences', () => Object.entries(AUDIENCES).map(([value, a]) => ({ value, label: a.label })));

panel.define('translate', async ({ payload, context }) => {
  // The issue comes from the module context, not the payload, so the panel can
  // only ever translate the issue the user is looking at.
  const issueKey = context.extension?.issue?.key;
  if (!issueKey) return { error: 'No issue in context.' };
  try {
    const input = await prepareTranslation(issueKey, payload?.audience, context.accountId);
    return await startJob('translate', context.accountId, input);
  } catch (e) {
    if (e?.name === 'NEEDS_AUTHENTICATION_ERR') throw e; // let Forge show its consent prompt
    console.error('translate failed', e);
    return { error: e.message || String(e) };
  }
});

panel.define('getJob', async ({ payload, context }) => {
  const job = await readJob(payload?.jobId, context.accountId);
  if (!job) return { status: 'missing' };
  if (job.status === 'running' && Date.now() - job.at > 5 * 60 * 1000) {
    return { status: 'error', error: 'This took too long. Try again.' };
  }
  const { accountId, ...rest } = job;
  return rest;
});

/** Statements about this issue, re-checked against the issue as it is now. */
panel.define('getStatements', async ({ context }) => {
  const issueKey = context.extension?.issue?.key;
  const list = await statementsForIssue(issueKey);
  if (!list.length) return [];
  const raw = await getIssueRaw(issueKey);
  await assertCanBrowse(context.accountId, issueKey);
  const anchors = computeAnchors(raw);
  return Promise.all(list.map((s) => refreshStatement(s, anchors)));
});

/**
 * Publishes a finished translation as a Jira comment and records it in the
 * ledger. Content comes from the server-side job (not the browser), and the
 * anchors are read fresh at the moment of publishing.
 */
panel.define('publish', async ({ payload, context }) => {
  const issueKey = context.extension?.issue?.key;
  const job = await readJob(payload?.jobId, context.accountId);
  if (!job || job.status !== 'done' || job.kind !== 'translate') return { error: 'Translate first, then publish.' };
  const result = job.result;
  if (result.issueKey !== issueKey) return { error: 'This translation belongs to another issue.' };
  try {
    const raw = await getIssueRaw(issueKey);
    await assertCanBrowse(context.accountId, issueKey);
    if (!(await canComment(context.accountId, issueKey))) return { error: 'You do not have permission to comment on this issue.' };
    const comment = await postComment(issueKey, translationToAdf(result, context.accountId));
    const statement = await saveStatement({
      issueKey,
      issueId: raw.id,
      issueSummary: raw.fields?.summary,
      audience: result.audience,
      audienceLabel: result.audienceLabel,
      kind: 'update',
      title: result.translation.title,
      translation: result.translation,
      sources: result.sources.filter((s) => s.cited),
      anchors: computeAnchors(raw),
      publishedBy: context.accountId,
      commentId: comment.id,
      status: 'active',
    });
    return { statement };
  } catch (e) {
    if (e?.name === 'NEEDS_AUTHENTICATION_ERR') throw e; // let Forge show its consent prompt
    console.error('publish failed', e);
    return { error: e.message || String(e) };
  }
});

/** Queues a correction draft for a drifted statement. */
panel.define('draftCorrection', async ({ payload, context }) => {
  const issueKey = context.extension?.issue?.key;
  const statement = await getStatement(payload?.statementId);
  if (!statement || statement.issueKey !== issueKey) return { error: 'Update not found.' };
  const raw = await getIssueRaw(issueKey);
  await assertCanBrowse(context.accountId, issueKey); // they must still be able to see the issue
  const anchors = computeAnchors(raw);
  const drift = diffAnchors(statement.anchors, anchors);
  if (!drift.length) return { error: 'Nothing has changed since this update.' };
  try {
    return await startJob('correct', context.accountId, { statement, drift, current: { summary: raw.fields?.summary, ...anchors } });
  } catch (e) {
    return { error: e.message || String(e) };
  }
});

/** Posts a drafted (and possibly edited) correction and supersedes the old statement. */
panel.define('publishCorrection', async ({ payload, context }) => {
  const issueKey = context.extension?.issue?.key;
  const old = await getStatement(payload?.statementId);
  const job = await readJob(payload?.jobId, context.accountId);
  if (!old || old.issueKey !== issueKey) return { error: 'Update not found.' };
  if (!job || job.status !== 'done' || job.kind !== 'correct') return { error: 'Draft the correction first.' };
  const message = (payload?.message || job.result.message || '').trim();
  if (!message) return { error: 'The correction is empty.' };
  try {
    const raw = await getIssueRaw(issueKey);
    await assertCanBrowse(context.accountId, issueKey);
    if (!(await canComment(context.accountId, issueKey))) return { error: 'You do not have permission to comment on this issue.' };
    const anchors = computeAnchors(raw);
    const drift = diffAnchors(old.anchors, anchors);
    const comment = await postComment(
      issueKey,
      correctionToAdf({ headline: job.result.headline, message, drift, original: old.title, accountId: context.accountId })
    );
    const replacement = await saveStatement({
      issueKey,
      issueId: raw.id,
      issueSummary: raw.fields?.summary,
      audience: old.audience,
      audienceLabel: old.audienceLabel,
      kind: 'correction',
      title: job.result.headline,
      message,
      translation: { ...old.translation, title: job.result.headline },
      sources: old.sources,
      anchors,
      publishedBy: context.accountId,
      commentId: comment.id,
      corrects: old.id,
      status: 'active',
    });
    await putStatement({ ...old, status: 'corrected', correctedBy: replacement.id, correctedAt: new Date().toISOString(), drift, health: healthOf(drift) });
    return { statement: replacement };
  } catch (e) {
    if (e?.name === 'NEEDS_AUTHENTICATION_ERR') throw e; // let Forge show its consent prompt
    console.error('publishCorrection failed', e);
    return { error: e.message || String(e) };
  }
});

export const panelHandler = panel.getDefinitions();

/* ═══ Ledger page ═══════════════════════════════════════════════════════════ */

const page = new Resolver();

/**
 * All stakeholder updates the current user is allowed to see, re-checked
 * against live Jira data. Statements about issues the user cannot browse are
 * left out entirely.
 */
page.define('getLedger', async ({ context }) => {
  const statements = await allStatements();
  const live = await visibleAnchors(statements.map((s) => s.issueId), context.accountId);
  const visible = statements.filter((s) => live[s.issueId]);
  return Promise.all(visible.map((s) => refreshStatement(s, live[s.issueId].anchors)));
});

page.define('getSampleState', () => getSampleState());

page.define('getUsage', () => getUsage());

page.define('runSampleStep', async ({ payload, context }) => {
  try {
    return { ok: true, ...(await runSampleStep(payload?.step, context.accountId)) };
  } catch (e) {
    if (e?.name === 'NEEDS_AUTHENTICATION_ERR') throw e; // let Forge show its consent prompt
    console.error('sample step failed', payload?.step, e);
    return { ok: false, error: e.message || String(e) };
  }
});

export const pageHandler = page.getDefinitions();

/* ═══ Async worker ══════════════════════════════════════════════════════════ */

export async function translateWorker(event) {
  const { jobId, kind, accountId, input } = event.body || {};
  try {
    const result = kind === 'correct' ? await draftCorrection(input) : await runTranslation(input);
    await kvs.set(`job:${jobId}`, { status: 'done', kind, accountId, at: Date.now(), result });
  } catch (e) {
    if (e?.name === 'NEEDS_AUTHENTICATION_ERR') throw e; // let Forge show its consent prompt
    console.error('worker failed', jobId, e);
    await kvs.set(`job:${jobId}`, { status: 'error', kind, accountId, at: Date.now(), error: e.message || String(e) });
  }
}

/* ═══ Triggers: keep the ledger honest ══════════════════════════════════════ */

/** Re-checks every active statement about one issue (runs as the app; nothing is shown to anyone here). */
async function recheckIssue(issueKeyOrId) {
  let raw;
  try {
    raw = await getIssueRaw(issueKeyOrId);
  } catch (e) {
    if (e?.name === 'NEEDS_AUTHENTICATION_ERR') throw e; // let Forge show its consent prompt
    console.warn('recheck: cannot read', issueKeyOrId, e.message);
    return;
  }
  const statements = await statementsForIssue(raw.key);
  if (!statements.length) return;
  const anchors = computeAnchors(raw);
  for (const s of statements) {
    const before = s.health;
    const after = await refreshStatement(s, anchors);
    if (after.health !== before) console.log(`statement ${s.id}: ${before} → ${after.health}`);
  }
}

export async function issueUpdated(event) {
  if (event.selfGenerated) return;
  await recheckIssue(event.issue?.key);
}

/** Link created/deleted: a new or cleared blocker changes the facts of both issues. */
export async function issueLinkChanged(event) {
  const link = event.issueLink || {};
  await recheckIssue(String(link.sourceIssueId || ''));
  await recheckIssue(String(link.destinationIssueId || ''));
}

/* ═══ Rovo actions ══════════════════════════════════════════════════════════ */

/** The person talking to the Rovo agent. */
const rovoUser = (payload, context) => context?.principal?.accountId || context?.accountId || payload?.context?.principal?.accountId;

export async function rovoTranslate(payload, context) {
  const accountId = rovoUser(payload, context);
  console.log('rovo context keys', Object.keys(context || {}), Object.keys(payload?.context || {}));
  if (!accountId) return 'I could not tell who is asking, so I cannot check permissions.';
  const issueKey = payload?.issueKey || payload?.context?.jira?.issueKey;
  if (!issueKey) return 'Please tell me which Jira issue to explain (for example POP-2).';
  try {
    return await translateIssue(issueKey.trim().toUpperCase(), payload?.audience, accountId);
  } catch (e) {
    if (e?.name === 'NEEDS_AUTHENTICATION_ERR') throw e; // let Forge show its consent prompt
    console.error('rovo translate failed', e);
    return `I could not translate ${issueKey}: ${e.message}`;
  }
}

/** "Which of our stakeholder updates are no longer true?" */
export async function rovoStaleUpdates(payload, context) {
  const accountId = rovoUser(payload, context);
  if (!accountId) return 'I could not tell who is asking, so I cannot check permissions.';
  const project = (payload?.projectKey || '').trim().toUpperCase();
  const statements = (await allStatements()).filter((s) => s.status !== 'corrected' && (!project || s.issueKey.startsWith(`${project}-`)));
  const live = await visibleAnchors(statements.map((s) => s.issueId), accountId);
  const checked = await Promise.all(statements.filter((s) => live[s.issueId]).map((s) => refreshStatement(s, live[s.issueId].anchors)));
  const stale = checked.filter((s) => s.health !== 'fresh');
  return {
    checked: checked.length,
    stale: stale.map((s) => ({
      issueKey: s.issueKey,
      update: humanDates(s.title),
      writtenFor: s.audienceLabel,
      publishedOn: humanDates(s.createdAt.slice(0, 10)),
      health: s.health === 'wrong' ? 'now wrong' : 'out of date',
      whatChanged: s.drift.map((d) => humanDates(`${d.label}: ${d.was} → ${d.now} (${d.note})`)),
    })),
  };
}
