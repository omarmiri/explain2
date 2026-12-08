import Resolver from '@forge/resolver';
import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { Queue } from '@forge/events';
import { translateIssue, prepareTranslation, runTranslation, draftCorrection } from './lib/translate';
import { AUDIENCES } from './lib/audiences';
import { computeAnchors, diffAnchors, healthOf } from './lib/anchors';
import { saveStatement, getStatement, putStatement, statementsForIssue, allStatements, refreshStatement } from './lib/ledger';
import { translationToAdf, correctionToAdf, postComment } from './lib/publish';
import { getIssueRaw, explain2PageUrl, getSiteUrl } from './lib/context';
import { humanDates } from './lib/dates';
import { assertBudget, getUsage } from './lib/usage';
import { browsableIssueIds, assertCanBrowse, canComment, isJiraAdmin, canBrowseKey, canReadPage } from './lib/access';
import { linkIssueIds } from './lib/links';
import { runSampleStep, getSampleState, getSamples, confluenceConnected } from './lib/sample';
import { runEval, lastEval } from './lib/evalrun';
import { pageIdFrom, jiraSays, readableQuote } from './lib/claims';
import {
  prepareWatch,
  readAndCheckPage,
  recheckPage,
  watchedFor,
  visiblePage,
  getWatched,
  allWatched,
  pageIdsForIssue,
  pageVersion,
  unwatch,
  dismissClaim,
  commentOnPage,
  fixJira,
  mentionsOf,
  claimFor,
} from './lib/pages';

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

async function getJob({ payload, context }) {
  const job = await readJob(payload?.jobId, context.accountId);
  if (!job) return { status: 'missing' };
  if (job.status === 'running' && Date.now() - job.at > 5 * 60 * 1000) {
    return { status: 'error', error: 'This took too long. Try again.' };
  }
  const { accountId, ...rest } = job;
  return rest;
}

panel.define('getJob', getJob);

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

/** Watched pages that say something about this ticket. */
panel.define('getMentions', async ({ context }) => {
  const issueKey = context.extension?.issue?.key;
  if (!issueKey || !(await canBrowseKey(context.accountId, issueKey))) return [];
  return mentionsOf(issueKey, context.accountId);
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

page.define('getSampleState', ({ payload }) => getSampleState(payload?.sample));

page.define('getSamples', () => getSamples());

page.define('getSetup', async () => ({ confluence: await confluenceConnected() }));

page.define('getUsage', () => getUsage());

page.define('getJob', getJob);

/* Watched Confluence pages */

page.define('getPages', ({ context }) => watchedFor(context.accountId));

/** Starts watching a page from a pasted link. The model reads it in the worker. */
page.define('watchPage', async ({ payload, context }) => {
  const pageId = pageIdFrom(payload?.link);
  if (!pageId) return { error: 'Paste the link to a Confluence page (it contains /pages/ and a number).' };
  try {
    const input = await prepareWatch(pageId, context.accountId);
    return await startJob('watch', context.accountId, input);
  } catch (e) {
    if (e?.name === 'NEEDS_AUTHENTICATION_ERR') throw e;
    return { error: e.message || String(e) };
  }
});

/** Re-checks the pages this person can see against Jira now (code only, no AI). */
page.define('recheckPages', async ({ context }) => {
  const visible = await watchedFor(context.accountId);
  for (const p of visible) {
    const record = await getWatched(p.pageId);
    if (record) await recheckPage(record);
  }
  return watchedFor(context.accountId);
});

/* How well explain2 reads pages: the last test-set run, and (for admins) a new one */

page.define('getEval', async ({ context }) => ({ last: (await lastEval()) || null, canRun: await isJiraAdmin(context.accountId) }));

page.define('runEval', async ({ context }) => {
  if (!(await isJiraAdmin(context.accountId))) return { error: 'Only Jira administrators can run the checks.' };
  try {
    return await startJob('eval', context.accountId, {});
  } catch (e) {
    return { error: e.message || String(e) };
  }
});

/** Runs one of the mismatch actions and returns the refreshed list of pages. */
const pageAction = (fn) => async ({ payload, context }) => {
  try {
    await fn(String(payload?.pageId || ''), String(payload?.claimId || ''), payload, context.accountId);
    return { pages: await watchedFor(context.accountId) };
  } catch (e) {
    if (e?.name === 'NEEDS_AUTHENTICATION_ERR') throw e;
    console.error('page action failed', e);
    return { error: e.message || String(e) };
  }
};

page.define('ignoreClaim', pageAction((pageId, claimId, p, who) => dismissClaim(pageId, claimId, who, Boolean(p?.undo))));
page.define('commentOnPage', pageAction((pageId, claimId, p, who) => commentOnPage(pageId, claimId, p?.message, who)));
/**
 * "Understand" on a mismatch: explains the statement's ticket right on the
 * explain2 page. The ticket comes from the stored statement, never from the
 * payload, and the same page and ticket permission checks apply.
 */
page.define('explainClaim', async ({ payload, context }) => {
  try {
    const { claim } = await claimFor(String(payload?.pageId || ''), String(payload?.claimId || ''), context.accountId);
    const input = await prepareTranslation(claim.issueKey, payload?.audience, context.accountId);
    return await startJob('translate', context.accountId, input);
  } catch (e) {
    if (e?.name === 'NEEDS_AUTHENTICATION_ERR') throw e;
    console.error('explain claim failed', e);
    return { error: e.message || String(e) };
  }
});

page.define('fixJira', pageAction((pageId, claimId, p, who) => fixJira(pageId, claimId, who)));

/** Stops watching. Allowed for whoever started watching it, or a Jira admin. */
page.define('unwatchPage', async ({ payload, context }) => {
  const record = await getWatched(String(payload?.pageId || ''));
  if (!record) return { ok: true };
  if (record.addedBy !== context.accountId && !(await isJiraAdmin(context.accountId))) {
    return { error: 'Only the person who added this page, or a Jira admin, can stop watching it.' };
  }
  await unwatch(record.pageId);
  return { ok: true };
});

page.define('runSampleStep', async ({ payload, context }) => {
  try {
    const result = await runSampleStep(payload?.step, context.accountId, payload?.sample);
    // The sample status page is watched straight away, so the demo shows it.
    if (result?.statusPageId) result.jobId = (await startJob('watch', context.accountId, { pageId: result.statusPageId, addedBy: context.accountId })).jobId;
    return { ok: true, ...result };
  } catch (e) {
    if (e?.name === 'NEEDS_AUTHENTICATION_ERR') throw e; // let Forge show its consent prompt
    console.error('sample step failed', payload?.step, e);
    return { ok: false, error: e.message || String(e) };
  }
});

export const pageHandler = page.getDefinitions();

/* ═══ Confluence: explain2 on the page itself ═══════════════════════════════ */

/**
 * What explain2 knows about one Confluence page, for the person looking at it:
 * nothing unless they can read the page, and only statements about tickets
 * they can browse. The page id comes from where the module is shown, never
 * from the payload.
 */
async function pageStatus(pageId, accountId) {
  const explain2Page = (await explain2PageUrl()) || null;
  if (!pageId) return { readable: false, explain2Page };
  if (!(await canReadPage(accountId, pageId))) return { readable: false, explain2Page };
  const record = await getWatched(pageId);
  if (!record) return { readable: true, watched: false, explain2Page };
  const view = await visiblePage(record, accountId);
  const claims = (view?.claims || []).map((c) => ({
    id: c.id,
    issueKey: c.issueKey,
    field: c.field,
    quote: readableQuote(c.quote),
    state: c.check?.state || 'unknown',
    jira: c.check?.state === 'mismatch' ? jiraSays(c) : null,
    dismissed: Boolean(c.dismissed),
    flagged: Boolean(c.flag),
  }));
  return {
    readable: true,
    watched: true,
    explain2Page,
    checkedAt: record.checkedAt || null,
    claims,
    mismatches: claims.filter((c) => c.state === 'mismatch' && !c.dismissed).length,
  };
}

const contentIdOf = (context) => String(context?.extension?.content?.id || '');

const confluence = new Resolver();

confluence.define('getPageStatus', ({ context }) => pageStatus(contentIdOf(context), context.accountId));

confluence.define('getSiteUrl', () => getSiteUrl().catch(() => ''));

/** "Watch this page" from the page itself: same path as pasting its link on the explain2 page. */
confluence.define('watchThisPage', async ({ context }) => {
  const pageId = contentIdOf(context);
  if (!pageId) return { error: 'This only works on a Confluence page.' };
  try {
    const input = await prepareWatch(pageId, context.accountId);
    return await startJob('watch', context.accountId, input);
  } catch (e) {
    if (e?.name === 'NEEDS_AUTHENTICATION_ERR') throw e;
    return { error: e.message || String(e) };
  }
});

confluence.define('getJob', getJob);

export const confluenceHandler = confluence.getDefinitions();

/** The byline item's label: whether this page still matches Jira, at a glance. */
export async function bylineProperties(payload, context) {
  try {
    const status = await pageStatus(String(payload?.extension?.content?.id || ''), context?.principal?.accountId);
    if (!status.readable || !status.watched) return { title: 'explain2', tooltip: 'Check what this page says against Jira' };
    if (status.mismatches) {
      const n = status.mismatches;
      return { title: `explain2 · ${n} no longer ${n === 1 ? 'matches' : 'match'} Jira`, tooltip: 'See which statements on this page Jira no longer supports' };
    }
    return { title: 'explain2 · matches Jira', tooltip: 'Every statement explain2 checks on this page still matches Jira' };
  } catch (e) {
    console.warn('byline properties failed', e.message);
    return { title: 'explain2' };
  }
}

/* ═══ Async worker ══════════════════════════════════════════════════════════ */

export async function translateWorker(event) {
  const { jobId, kind, accountId, input } = event.body || {};
  try {
    let result;
    if (kind === 'correct') result = await draftCorrection(input);
    else if (kind === 'eval') result = (await runEval(accountId)).summary;
    else if (kind === 'watch' || kind === 'reread') {
      const page = await readAndCheckPage(input.pageId, input.addedBy);
      result = { pageId: page.pageId, title: page.title, claims: page.claims.length };
    } else result = await runTranslation(input);
    await kvs.set(`job:${jobId}`, { status: 'done', kind, accountId, at: Date.now(), result });
  } catch (e) {
    if (e?.name === 'NEEDS_AUTHENTICATION_ERR') throw e; // let Forge show its consent prompt
    console.error('worker failed', jobId, e);
    await kvs.set(`job:${jobId}`, { status: 'error', kind, accountId, at: Date.now(), error: e.message || String(e) });
  }
}

/* ═══ Triggers: keep the ledger honest ══════════════════════════════════════ */

/**
 * Re-checks every active statement about one issue (runs as the app; nothing is shown to anyone here).
 * A blocker's change (done, reopened) changes whether the issues it blocks are
 * blocked, and pages name the blocked issue, not the blocker: so those are
 * re-checked too, one level deep.
 */
async function recheckIssue(issueKeyOrId, { followBlocked = true } = {}) {
  if (!issueKeyOrId) return;
  let raw;
  try {
    raw = await getIssueRaw(issueKeyOrId);
  } catch (e) {
    if (e?.name === 'NEEDS_AUTHENTICATION_ERR') throw e; // let Forge show its consent prompt
    console.warn('recheck: cannot read', issueKeyOrId, e.message);
    return;
  }
  await recheckPagesFor(raw.key);
  if (followBlocked) {
    const blocked = (raw.fields?.issuelinks || [])
      .filter((l) => l.outwardIssue && /block/i.test(l.type?.outward || ''))
      .map((l) => l.outwardIssue.key);
    for (const key of blocked) await recheckIssue(key, { followBlocked: false });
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

/** Watched pages that mention this ticket: compare their claims with Jira again. */
async function recheckPagesFor(issueKey) {
  for (const pageId of await pageIdsForIssue(issueKey)) {
    const record = await getWatched(pageId);
    if (record) await recheckPage(record);
  }
}

/** Re-reads a watched page with the model, as a background job. Skipped once today's AI budget is spent. */
async function queueReread(record) {
  try {
    await startJob('reread', 'system', { pageId: record.pageId, addedBy: record.addedBy });
  } catch (e) {
    console.warn(`page ${record.pageId}: not re-read (${e.message})`);
  }
}

/** A watched page was edited: its claims may have changed, so read it again. */
export async function pageUpdated(event) {
  const pageId = String(event?.content?.id || event?.page?.id || '');
  console.log(`page event: ${pageId || 'no id'} (${Object.keys(event || {}).join(', ')})`);
  const record = pageId && (await getWatched(pageId));
  if (!record) return;
  const version = event?.content?.version?.number || (await pageVersion(pageId));
  if (version && version === record.version) return;
  console.log(`page ${pageId}: edited (v${record.version} → v${version}), re-reading`);
  await queueReread(record);
}

/** Daily: re-read pages whose text changed, and re-check every page against Jira. */
export async function dailyCheck() {
  for (const record of await allWatched()) {
    try {
      const version = await pageVersion(record.pageId);
      if (version && version !== record.version) await queueReread(record);
      else await recheckPage(record);
    } catch (e) {
      console.warn(`daily check ${record.pageId}: ${e.message}`);
    }
  }
}

export async function issueUpdated(event) {
  if (event.selfGenerated) return;
  await recheckIssue(event.issue?.key);
}

/** Link created/deleted: a new or cleared blocker changes the facts of both issues. */
export async function issueLinkChanged(event) {
  const ids = linkIssueIds(event);
  if (!ids.length) console.warn(`issue link event without issue ids (${Object.keys(event || {}).join(', ')})`);
  // Both ends: a deleted link leaves no trace on either issue to follow.
  for (const id of ids) await recheckIssue(id, { followBlocked: false });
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

/** "Watch this page": starts watching a Confluence page from a link or id. */
export async function rovoWatchPage(payload, context) {
  const accountId = rovoUser(payload, context);
  if (!accountId) return 'I could not tell who is asking, so I cannot check permissions.';
  const raw = String(payload?.pageLink || payload?.context?.confluence?.contentId || '').trim();
  const pageId = /^\d+$/.test(raw) ? raw : pageIdFrom(raw);
  if (!pageId) return 'Please give me the link to a Confluence page (it contains /pages/ and a number).';
  try {
    const input = await prepareWatch(pageId, accountId);
    await startJob('watch', accountId, input);
    const url = await explain2PageUrl();
    return {
      result: 'explain2 is now reading the page. In about a minute its statements about Jira tickets appear on the explain2 page, and explain2 checks them again whenever a ticket or the page changes, and daily.',
      explain2Page: url || undefined,
    };
  } catch (e) {
    if (e?.name === 'NEEDS_AUTHENTICATION_ERR') throw e;
    return e.message || String(e);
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
  const decideAt = await explain2PageUrl();
  const site = await getSiteUrl();
  const pages = (await watchedFor(accountId)).map((p) => ({
    ...p,
    claims: p.claims.filter((c) => c.check?.state === 'mismatch' && !c.dismissed && (!project || c.issueKey.startsWith(`${project}-`))),
  }));
  return {
    checked: checked.length,
    pagesWatched: pages.length,
    pageMismatches: pages.flatMap((p) =>
      p.claims.map((c) => ({
        page: p.title,
        pageUrl: p.url,
        issueKey: c.issueKey,
        pageSays: c.quote,
        jiraSays: humanDates(jiraSays(c)),
        alreadyFlagged: c.flag ? 'a comment was added to the page' : undefined,
        decideAt: decideAt || undefined,
      })),
    ),
    stale: stale.map((s) => ({
      issueKey: s.issueKey,
      update: humanDates(s.title),
      writtenFor: s.audienceLabel,
      publishedOn: humanDates(s.createdAt.slice(0, 10)),
      health: s.health === 'wrong' ? 'now wrong' : 'out of date',
      whatChanged: s.drift.map((d) => humanDates(`${d.label}: ${d.was} → ${d.now} (${d.note})`)),
      correctAt: site ? `${site}/browse/${s.issueKey}` : undefined, // the panel there drafts the correction
    })),
    explain2Page: decideAt || undefined,
  };
}
