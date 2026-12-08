import api, { route } from '@forge/api';
import { kvs, WhereConditions } from '@forge/kvs';
import { llmChat } from './usage';
import { MODEL, extractArguments } from './translate';
import { computeAnchors } from './anchors';
import { getIssueRaw } from './context';
import { canReadPage, browsableIssueIds, canBrowseKey, canEditPage, canEditIssue } from './access';
import { humanDates } from './dates';
import {
  FIELDS,
  STATUSES,
  BLOCKED,
  storageToText,
  extractIssueKeys,
  verifyClaims,
  checkClaims,
  jiraFixFor,
  findVersion,
  newMismatches,
  jiraSays,
  escapeHtml,
} from './claims';

/*
 * Watched Confluence pages.
 *
 * Keys:
 *   page:<pageId>              the page, its claims and their last check
 *   pageidx:<ISSUE-KEY>:<id>   which watched pages mention a ticket, so a Jira
 *                              change re-checks only the pages it affects
 *
 * Re-checking claims against Jira is code only (no AI). The model runs only
 * when a page is first watched or its text changes.
 */

const PAGE = 'page:';
const INDEX = 'pageidx:';
const MAX_KEYS = 25; // tickets read per page
const MAX_TEXT = 12000; // characters of page text sent to the model

/* ── Storage ──────────────────────────────────────────────────────────────── */

async function queryAll(prefix) {
  const out = [];
  let cursor;
  do {
    let q = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(100);
    if (cursor) q = q.cursor(cursor);
    const res = await q.getMany();
    out.push(...res.results);
    cursor = res.nextCursor;
  } while (cursor);
  return out;
}

export const getWatched = (pageId) => kvs.get(`${PAGE}${pageId}`);
export const allWatched = async () => (await queryAll(PAGE)).map((r) => r.value);

export async function pageIdsForIssue(issueKey) {
  return (await queryAll(`${INDEX}${issueKey}:`)).map((r) => r.value);
}

async function saveWatched(record, previousKeys = []) {
  await kvs.set(`${PAGE}${record.pageId}`, record);
  for (const k of previousKeys) if (!record.issueKeys.includes(k)) await kvs.delete(`${INDEX}${k}:${record.pageId}`);
  for (const k of record.issueKeys) await kvs.set(`${INDEX}${k}:${record.pageId}`, record.pageId);
  return record;
}

export async function unwatch(pageId) {
  const record = await getWatched(pageId);
  if (!record) return;
  for (const k of record.issueKeys || []) await kvs.delete(`${INDEX}${k}:${pageId}`);
  await kvs.delete(`${PAGE}${pageId}`);
}

/* ── Reading Confluence and Jira ──────────────────────────────────────────── */

export async function fetchPage(pageId) {
  const res = await api.asApp().requestConfluence(route`/wiki/api/v2/pages/${pageId}?body-format=storage`, {
    headers: { Accept: 'application/json' },
  });
  if (res.status === 404) throw new Error('That page does not exist, or explain2 cannot see it.');
  if (!res.ok) throw new Error(`Could not read the page (HTTP ${res.status}).`);
  const p = await res.json();
  const base = p._links?.base || '';
  return {
    pageId: String(p.id),
    title: p.title,
    url: `${base}${p._links?.webui || ''}`,
    version: p.version?.number || 0,
    editedAt: p.version?.createdAt || null,
    // The page's owner answers for it; the last editor is the fallback.
    authorId: p.ownerId || p.version?.authorId || p.authorId || null,
    storage: p.body?.storage?.value || '',
  };
}

/** Current anchors for each ticket that exists, keyed by issue key. */
export async function anchorsFor(keys) {
  const out = {};
  await Promise.all(
    keys.slice(0, MAX_KEYS).map(async (key) => {
      try {
        const raw = await getIssueRaw(key);
        out[raw.key] = { id: String(raw.id), summary: raw.fields?.summary, anchors: computeAnchors(raw) };
      } catch {
        // Not a ticket (e.g. a pen-test finding id), or not readable: skip it.
      }
    })
  );
  return out;
}

/* ── The model's part: list what the page says ────────────────────────────── */

const CLAIMS_TOOL = {
  type: 'function',
  function: {
    name: 'submit_claims',
    description: 'Submit the checkable statements the page makes about the listed tickets.',
    parameters: {
      type: 'object',
      properties: {
        claims: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              issueKey: { type: 'string', description: 'The ticket the statement is about, from the list.' },
              field: { type: 'string', enum: FIELDS },
              value: {
                type: 'string',
                description:
                  'dueDate: YYYY-MM-DD for a day, YYYY-MM for a month, YYYY-Q1..Q4 for a quarter. ' +
                  `release: the release name as written. status: one of ${STATUSES.join(', ')}. blocked: one of ${BLOCKED.join(', ')}.`,
              },
              quote: { type: 'string', description: 'The exact words from the page that make the statement, copied character for character (one sentence or less).' },
            },
            required: ['issueKey', 'field', 'value', 'quote'],
          },
        },
      },
      required: ['claims'],
    },
  },
};

const CLAIMS_PROMPT = `You read a Confluence status page and list the checkable statements it makes about specific Jira tickets.

Only these kinds of statement count:
- dueDate: when the work will be finished, ship or go live.
- release: which release the work ships in.
- status: whether the work is not started, in progress, done or on hold.
- blocked: whether the work is currently blocked or not.

Rules:
- Only statements the page presents as the current plan or state. Skip history ("was planned for", "originally", "last month we said"), goals, targets for metrics, meeting dates, and dates about anything other than a listed ticket.
- When a listed ticket is "targeted for", "expected in" or "aimed at" a date, that is its due date, not a goal. Goals to skip are outcomes to reach ("cut sign-up time to 5 minutes by April"), not when a ticket is planned.
- Each statement must be about exactly one ticket in the list. The page may name it by key or by an unmistakable description; if you are not sure which ticket a sentence means, leave it out.
- If one sentence makes statements about two tickets, list each separately with the same quote.
- Tables: in the page text, a table row is one line with cells separated by " | ". Each row is about the ticket named in that row. A short cell in a status or timing column ("Done", "In progress", "Ships in Release 3", "Due in March") is a statement about that ticket, as much as a full sentence is. Go through every row. For a row, quote the whole row line, without the leading or trailing " | ".
- quote must be copied exactly from the page, including punctuation, and must contain the value (the date, the release name, or the status words).
- Resolve dates without a year from the page's date. "End of January" or "in January" is a month (YYYY-MM), not a day.
- Do not guess. An empty list is a fine answer.`;

/** Asks the model for the page's claims, then keeps only those code can verify. */
export async function extractClaims(page, tickets) {
  const text = storageToText(page.storage).slice(0, MAX_TEXT);
  const keys = Object.keys(tickets);
  const list = keys.map((k) => `- ${k}: ${tickets[k].summary}`).join('\n');
  const response = await llmChat({
    model: MODEL,
    max_completion_tokens: 1500,
    messages: [
      { role: 'system', content: CLAIMS_PROMPT },
      {
        role: 'user',
        content: `Page title: ${page.title}\nPage last edited: ${String(page.editedAt || '').slice(0, 10) || 'unknown'}\n\nTickets linked from the page:\n${list}\n\nPage text:\n"""\n${text}\n"""`,
      },
    ],
    tools: [CLAIMS_TOOL],
    tool_choice: { type: 'function', function: { name: 'submit_claims' } },
  });
  const args = extractArguments(response);
  let raw = args?.claims;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      raw = [];
    }
  }
  return verifyClaims(raw, text, keys);
}

/* ── Watching ─────────────────────────────────────────────────────────────── */

/**
 * Checks a page can be watched by this person and returns the job input for
 * the worker. Throws a readable error otherwise.
 */
export async function prepareWatch(pageId, accountId) {
  if (!(await canReadPage(accountId, pageId))) throw new Error('You cannot read that page, so explain2 will not watch it for you.');
  const page = await fetchPage(pageId);
  const keys = extractIssueKeys(page.storage);
  if (!keys.length) throw new Error('That page does not link or mention any Jira tickets, so there is nothing to check.');
  const tickets = await anchorsFor(keys);
  const ids = Object.values(tickets).map((t) => t.id);
  if (!ids.length) throw new Error('None of the ticket keys on that page exist in this Jira site.');
  const allowed = await browsableIssueIds(accountId, ids);
  if (!allowed.size) throw new Error('You cannot see any of the tickets that page links.');
  return { pageId, addedBy: accountId };
}

/**
 * Reads the page, lists its claims (model + code checks), compares them with
 * Jira and stores the result. Used when a page is first watched and whenever
 * its text changes.
 */
export async function readAndCheckPage(pageId, addedBy) {
  const existing = await getWatched(pageId);
  const page = await fetchPage(pageId);
  const tickets = await anchorsFor(extractIssueKeys(page.storage));
  const { claims, rejected } = await extractClaims(page, tickets);
  const anchors = Object.fromEntries(Object.entries(tickets).map(([k, t]) => [k, t.anchors]));
  const record = {
    pageId: page.pageId,
    title: page.title,
    url: page.url,
    version: page.version,
    editedAt: page.editedAt,
    authorId: page.authorId,
    addedBy: existing?.addedBy || addedBy || null,
    addedAt: existing?.addedAt || new Date().toISOString(),
    issueKeys: Object.keys(tickets),
    tickets: Object.fromEntries(Object.entries(tickets).map(([k, t]) => [k, { id: t.id, summary: t.summary }])),
    claims: checkClaims(claims, anchors),
    rejected: rejected.length,
    // Decisions people made about claims survive a re-read when the claim is still on the page.
    dismissed: keepFor(existing?.dismissed, claims),
    flags: keepFor(existing?.flags, claims),
    history: existing?.history || [],
    readAt: new Date().toISOString(),
    checkedAt: new Date().toISOString(),
  };
  const saved = await saveWatched(record, existing?.issueKeys || []);
  if (existing) await notifyMismatches(saved, newMismatches(existing.claims, saved.claims, saved.dismissed));
  return saved;
}

const keepFor = (map, claims) => Object.fromEntries(Object.entries(map || {}).filter(([id]) => claims.some((c) => c.id === id)));

/** Re-checks a page's claims against Jira as it is now. Code only, no AI. */
export async function recheckPage(record) {
  const tickets = await anchorsFor(record.issueKeys || []);
  const anchors = Object.fromEntries(Object.entries(tickets).map(([k, t]) => [k, t.anchors]));
  const claims = checkClaims(record.claims, anchors);
  const changed = JSON.stringify(claims.map((c) => c.check)) !== JSON.stringify((record.claims || []).map((c) => c.check));
  const updated = { ...record, claims, checkedAt: new Date().toISOString() };
  if (changed) {
    const was = (record.claims || []).filter((c) => c.check?.state === 'mismatch').length;
    const now = claims.filter((c) => c.check?.state === 'mismatch').length;
    console.log(`page ${record.pageId}: mismatches ${was} → ${now}`);
  }
  await kvs.set(`${PAGE}${record.pageId}`, updated);
  if (changed) await notifyMismatches(updated, newMismatches(record.claims, claims, record.dismissed));
  return updated;
}

/** Has the page's text changed since explain2 last read it? */
export async function pageVersion(pageId) {
  const res = await api.asApp().requestConfluence(route`/wiki/api/v2/pages/${pageId}`, { headers: { Accept: 'application/json' } });
  if (!res.ok) return null;
  return (await res.json()).version?.number || null;
}

/**
 * The watched pages one person may see: pages they can read, and on each only
 * the claims about tickets they can browse.
 */
export async function watchedFor(accountId) {
  const pages = await allWatched();
  const out = [];
  for (const p of pages) {
    const view = await visiblePage(p, accountId);
    if (view) out.push(view);
  }
  return out.sort((a, b) => String(b.checkedAt).localeCompare(String(a.checkedAt)));
}

/** One watched page as this person may see it, or null if they can't read it. */
export async function visiblePage(p, accountId) {
  if (!(await canReadPage(accountId, p.pageId))) return null;
  const ids = Object.values(p.tickets || {}).map((t) => t.id);
  const allowed = await browsableIssueIds(accountId, ids);
  const visibleKeys = new Set(Object.entries(p.tickets || {}).filter(([, t]) => allowed.has(String(t.id))).map(([k]) => k));
  return {
    ...p,
    issueKeys: p.issueKeys.filter((k) => visibleKeys.has(k)),
    claims: (p.claims || [])
      .filter((c) => visibleKeys.has(c.issueKey))
      .map((c) => ({ ...c, dismissed: p.dismissed?.[c.id] || null, flag: p.flags?.[c.id] || null, fix: jiraFixFor(c) })),
    history: undefined,
    tickets: Object.fromEntries(Object.entries(p.tickets || {}).filter(([k]) => visibleKeys.has(k))),
  };
}

/* ── Telling the page's owner ─────────────────────────────────────────────── */

/**
 * Emails the person who last edited the page, and whoever asked explain2 to
 * watch it, when a statement that matched Jira stops matching. Uses Jira's
 * issue notification, so only people who can see the ticket get it. Failures
 * are logged, never fatal.
 */
async function notifyMismatches(record, claimIds) {
  if (!claimIds.length) return;
  const recipients = [...new Set([record.authorId, record.addedBy].filter(Boolean))];
  for (const id of claimIds) {
    const c = record.claims.find((x) => x.id === id);
    if (!c) continue;
    const to = [];
    for (const accountId of recipients) if (await canBrowseKey(accountId, c.issueKey)) to.push({ accountId });
    if (!to.length) continue;
    const text =
      `The Confluence page "${record.title}" says "${c.quote}". ` +
      `In Jira, ${c.issueKey} has changed: ${jiraSays(c)}. ` +
      `Open the explain2 page in Jira to update the page, correct Jira, or ignore it. Page: ${record.url}`;
    try {
      const res = await api.asApp().requestJira(route`/rest/api/3/issue/${c.issueKey}/notify`, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          subject: `explain2: "${record.title}" no longer matches ${c.issueKey}`,
          textBody: text,
          htmlBody: `<p>${escapeHtml(text).replace(escapeHtml(record.url), `<a href="${escapeHtml(record.url)}">${escapeHtml(record.url)}</a>`)}</p>`,
          to: { users: to },
        }),
      });
      const why = res.ok ? '' : ` ${(await res.text().catch(() => '')).slice(0, 300)}`;
      console.log(`notify ${record.pageId} ${id}: HTTP ${res.status} to ${to.length}${why}`);
    } catch (e) {
      console.warn(`notify ${record.pageId} ${id} failed: ${e.message}`);
    }
  }
}

/* ── What a person can do about a mismatch ────────────────────────────────── */

export async function claimFor(pageId, claimId, accountId) {
  const record = await getWatched(pageId);
  const claim = record?.claims?.find((c) => c.id === claimId);
  if (!record || !claim) throw new Error('That statement is no longer on the page. Check again.');
  if (!(await canReadPage(accountId, pageId))) throw new Error('You cannot read that page.');
  if (!(await canBrowseKey(accountId, claim.issueKey))) throw new Error('You cannot see that ticket.');
  return { record, claim };
}

async function saveWithHistory(record, entry) {
  const updated = { ...record, history: [...(record.history || []), { ...entry, at: new Date().toISOString() }].slice(-50) };
  await kvs.set(`${PAGE}${record.pageId}`, updated);
  return updated;
}

async function displayName(accountId) {
  try {
    const res = await api.asApp().requestJira(route`/rest/api/3/user?accountId=${accountId}`, { headers: { Accept: 'application/json' } });
    return res.ok ? (await res.json()).displayName : null;
  } catch {
    return null;
  }
}

/** "Ignore": the statement stays listed under ignored, and no one is notified about it. */
export async function dismissClaim(pageId, claimId, accountId, undo = false) {
  const { record } = await claimFor(pageId, claimId, accountId);
  const dismissed = { ...(record.dismissed || {}) };
  if (undo) delete dismissed[claimId];
  else dismissed[claimId] = { by: accountId, at: new Date().toISOString() };
  return saveWithHistory({ ...record, dismissed }, { by: accountId, claimId, action: undo ? 'unignore' : 'ignore' });
}

/**
 * "The page is out of date": posts the (possibly edited) note as a comment on
 * the page, only for people allowed to edit it. The page itself is not changed.
 */
export async function commentOnPage(pageId, claimId, message, accountId) {
  const { record, claim } = await claimFor(pageId, claimId, accountId);
  if (claim.check?.state !== 'mismatch') throw new Error('That statement matches Jira again. Nothing to correct.');
  if (!(await canEditPage(accountId, pageId))) throw new Error('Only people who can edit the page can post a correction on it.');
  const text = String(message || '').trim();
  if (!text) throw new Error('The note is empty.');
  const who = (await displayName(accountId)) || 'someone';
  const body =
    text
      .split(/\n{2,}/)
      .map((para) => `<p>${escapeHtml(para).replace(/\n/g, '<br/>')}</p>`)
      .join('') + `<p><em>Posted by ${escapeHtml(who)} with explain2, ${escapeHtml(humanDates(new Date().toISOString().slice(0, 10)))}.</em></p>`;
  // Confluence REST v2 (the v1 comment endpoint answers 410 Gone).
  const res = await api.asApp().requestConfluence(route`/wiki/api/v2/footer-comments`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ pageId, body: { representation: 'storage', value: body } }),
  });
  if (res.status === 401 || res.status === 403) {
    throw new Error('explain2 is not yet allowed to comment on pages. A site admin needs to accept the app update in Manage apps.');
  }
  if (!res.ok) throw new Error(`Could not add the comment (HTTP ${res.status}).`);
  const comment = await res.json();
  const base = record.url.split('/wiki/')[0];
  const url = comment._links?.webui ? `${base}/wiki${comment._links.webui}` : record.url;
  const flags = { ...(record.flags || {}), [claimId]: { by: accountId, at: new Date().toISOString(), url } };
  return saveWithHistory({ ...record, flags }, { by: accountId, claimId, action: 'comment', url });
}

/**
 * "Jira is out of date": sets the due date or release to what the page says,
 * only for people allowed to edit the ticket, then re-checks the page.
 */
export async function fixJira(pageId, claimId, accountId) {
  const { record, claim } = await claimFor(pageId, claimId, accountId);
  const fix = jiraFixFor(claim);
  if (!fix) throw new Error('explain2 cannot change this in one click. Open the ticket in Jira.');
  if (claim.check?.state !== 'mismatch') throw new Error('Jira already matches the page.');
  if (!(await canEditIssue(accountId, claim.issueKey))) throw new Error(`You do not have permission to edit ${claim.issueKey}.`);

  let fields;
  if (fix.field === 'dueDate') fields = { duedate: fix.value };
  else {
    const project = claim.issueKey.split('-')[0];
    const res = await api.asApp().requestJira(route`/rest/api/3/project/${project}/versions`, { headers: { Accept: 'application/json' } });
    const version = findVersion(res.ok ? await res.json() : [], fix.value);
    if (!version) throw new Error(`There is no release called "${fix.value}" in ${project}.`);
    fields = { fixVersions: [{ id: version.id }] };
  }
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${claim.issueKey}`, {
    method: 'PUT',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) throw new Error(`Jira did not accept the change (HTTP ${res.status}).`);
  const logged = await saveWithHistory(record, { by: accountId, claimId, action: 'jira', change: fix.label });
  // The app's own edit does not fire the issue trigger for this app, so check now.
  return recheckPage(logged);
}

/** Watched pages that mention one ticket, with only that ticket's statements. For the issue panel. */
export async function mentionsOf(issueKey, accountId) {
  const out = [];
  for (const pageId of await pageIdsForIssue(issueKey)) {
    const p = await getWatched(pageId);
    if (!p || !(await canReadPage(accountId, pageId))) continue;
    const claims = (p.claims || []).filter((c) => c.issueKey === issueKey && !p.dismissed?.[c.id]);
    if (!claims.length) continue;
    out.push({ pageId, title: p.title, url: p.url, claims: claims.map((c) => ({ id: c.id, field: c.field, quote: c.quote, check: c.check })) });
  }
  return out;
}
