import { humanDates } from './dates';

/*
 * Page claims: the pure part of watching Confluence pages.
 *
 * The rule explain2 follows:
 *   1. A watched page links Jira tickets (Jira macro, /browse/ link, smart
 *      link, or the key written in the text).
 *   2. The model lists the checkable things the page says about those tickets:
 *      due date, release, status, blocked. Each comes with a short quote.
 *   3. Code throws away any claim whose quote is not on the page word for
 *      word, whose ticket is not linked from the page, or whose value does not
 *      appear in its own quote.
 *   4. Each surviving claim is compared with the ticket's current Jira fields
 *      in code, never by the model.
 *
 * Everything here is deterministic and has no Atlassian calls.
 */

export const FIELDS = ['dueDate', 'release', 'status', 'blocked'];
export const STATUSES = ['not started', 'in progress', 'done', 'on hold'];
export const BLOCKED = ['blocked', 'not blocked'];

const KEY = /\b([A-Z][A-Z0-9]{1,9}-\d{1,6})\b/g;

/** Page id from a pasted link, a `pageId=` link, or the bare number. */
export function pageIdFrom(input) {
  const s = String(input || '').trim();
  if (/^\d{3,}$/.test(s)) return s;
  const m = s.match(/\/pages\/(?:edit-v2\/|edit\/)?(\d{3,})/) || s.match(/[?&]pageId=(\d{3,})/);
  return m ? m[1] : null;
}

/* ── Page text ────────────────────────────────────────────────────────────── */

const ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', ndash: '–', mdash: '—', hellip: '…' };
const decode = (s) =>
  s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);

/** Ticket key a Jira macro, /browse/ link or smart link points to. */
const keyInMacro = (macro) => macro.match(/<ac:parameter[^>]*ac:name="key"[^>]*>\s*([A-Z][A-Z0-9]{1,9}-\d+)\s*</)?.[1];
const keyInHref = (href) => href.match(/\/browse\/([A-Z][A-Z0-9]{1,9}-\d+)/)?.[1];

/**
 * Confluence storage format → readable text, one block per line. Jira macros
 * and links to tickets become the ticket key, so quotes read naturally
 * ("Patient sign-in (POP-2) ships on …").
 */
export function storageToText(storage) {
  return decode(
    String(storage || '')
      .replace(/<ac:structured-macro[^>]*ac:name="jira"[\s\S]*?<\/ac:structured-macro>/g, (m) => ` ${keyInMacro(m) || ''} `)
      .replace(/<a\b[^>]*href="([^"]*)"[^>]*>[\s\S]*?<\/a>/g, (m, href) => {
        const key = keyInHref(href);
        return key ? ` ${key} ` : m.replace(/<[^>]+>/g, '');
      })
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<(br|\/p|\/h\d|\/li|\/tr|\/div|\/blockquote)\b[^>]*>/gi, '\n')
      .replace(/<\/t[dh]>/gi, ' | ')
      .replace(/<[^>]+>/g, ' ')
  )
    .split('\n')
    .map((l) => l.replace(/[ \t ]+/g, ' ').replace(/\s+([,.;:)])/g, '$1').replace(/\(\s+/g, '(').trim())
    .filter(Boolean)
    .join('\n');
}

/** Ticket keys the page links or names, in order of first appearance. */
export function extractIssueKeys(storage) {
  const s = String(storage || '');
  const keys = [];
  const add = (k) => k && !keys.includes(k) && keys.push(k);
  for (const m of s.matchAll(/<ac:structured-macro[^>]*ac:name="jira"[\s\S]*?<\/ac:structured-macro>/g)) add(keyInMacro(m[0]));
  for (const m of s.matchAll(/href="([^"]*)"/g)) add(keyInHref(m[1]));
  for (const m of storageToText(s).matchAll(KEY)) add(m[1]);
  return keys;
}

/* ── Quote check ──────────────────────────────────────────────────────────── */

/** Lowercase, straight quotes, plain dashes, single spaces: what "word for word" compares. */
export const normalise = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/[‘’`]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/…/g, '...')
    .replace(/\s*\|\s*/g, ' ') // table cells: a quote may run across them
    .replace(/\s+/g, ' ')
    .trim();

/* ── Values ───────────────────────────────────────────────────────────────── */

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const pad = (n) => String(n).padStart(2, '0');

/**
 * A promised date at the precision the page used:
 *   2027-01-04 → day, 2027-01 → month, 2027-Q1 → quarter.
 */
export function parseDateValue(v) {
  const s = String(v || '').trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) {
    const d = new Date(`${s}T00:00:00Z`);
    if (Number.isNaN(d.getTime()) || d.getUTCDate() !== Number(m[3])) return null;
    return { precision: 'day', from: s, to: s };
  }
  m = s.match(/^(\d{4})-(\d{2})$/);
  if (m && +m[2] >= 1 && +m[2] <= 12) {
    const last = new Date(Date.UTC(+m[1], +m[2], 0)).getUTCDate();
    return { precision: 'month', from: `${s}-01`, to: `${s}-${pad(last)}` };
  }
  m = s.match(/^(\d{4})-Q([1-4])$/i);
  if (m) {
    const q = +m[2];
    const endMonth = q * 3;
    const last = new Date(Date.UTC(+m[1], endMonth, 0)).getUTCDate();
    return { precision: 'quarter', from: `${m[1]}-${pad(endMonth - 2)}-01`, to: `${m[1]}-${pad(endMonth)}-${pad(last)}` };
  }
  return null;
}

/** How a promised date reads to people: "4 January 2027", "January 2027", "Q1 2027". */
export function describeDate(v) {
  const p = parseDateValue(v);
  if (!p) return String(v);
  if (p.precision === 'day') return humanDates(p.from);
  if (p.precision === 'month') {
    const [y, mo] = p.from.split('-');
    return `${MONTHS[+mo - 1].replace(/^./, (c) => c.toUpperCase())} ${y}`;
  }
  return `${String(v).slice(5).toUpperCase()} ${String(v).slice(0, 4)}`;
}

/** "Release 2.4", "release 2.4", "v2.4", "2.4" all become "2.4". */
export const releaseToken = (name) =>
  normalise(name)
    .replace(/^(the\s+)?(release|version|rel\.?|v)\s*/i, '')
    .replace(/\s+release$/, '')
    .trim();

/** Does the quote actually contain the value the model read from it? */
function valueInQuote(field, value, quote) {
  const q = normalise(quote);
  if (field === 'dueDate') {
    const p = parseDateValue(value);
    const [y, mo, d] = p.from.split('-');
    const month = MONTHS[+mo - 1];
    if (p.precision === 'quarter') return q.includes(`q${String(value).slice(-1)}`) || q.includes('quarter');
    const named = q.includes(month) || q.includes(month.slice(0, 3));
    const numeric = q.includes(`${y}-${mo}`) || q.includes(`${+d}/${+mo}`) || q.includes(`${+mo}/${+d}`);
    return named || numeric;
  }
  if (field === 'release') {
    const t = releaseToken(value);
    return Boolean(t) && q.includes(t);
  }
  return true; // status and blocked are worded too many ways to check mechanically
}

/**
 * Keeps only claims that pass every check. Returns the kept claims and, for
 * the record, why the others were dropped.
 */
/**
 * A table cell such as "Done" is too short to stand as a quote, but its row
 * names the ticket. Returns that row when exactly one line holds both the
 * cell and the ticket's key, so the statement is tied to the right ticket.
 */
function rowOf(lines, quote, issueKey) {
  const q = normalise(quote);
  const k = issueKey.toLowerCase();
  if (!q) return null;
  const rows = lines.filter((l) => l.includes('|') && normalise(l).includes(q) && normalise(l).includes(k));
  return rows.length === 1 ? rows[0].replace(/^[\s|]+|[\s|]+$/g, '') : null;
}

export function verifyClaims(raw, pageText, issueKeys) {
  const text = normalise(pageText);
  const lines = String(pageText || '').split('\n');
  const keys = new Set(issueKeys);
  const kept = [];
  const rejected = [];
  const seen = new Set();

  for (const c of Array.isArray(raw) ? raw : []) {
    const issueKey = String(c?.issueKey || '').trim().toUpperCase();
    const field = String(c?.field || '').trim();
    let value = String(c?.value ?? '').trim();
    let quote = String(c?.quote || '').trim().replace(/^["“']|["”']$/g, '');
    if (normalise(quote).length < 8) quote = rowOf(lines, quote, issueKey) || quote;
    const reject = (why) => rejected.push({ issueKey, field, value, quote, why });

    if (!keys.has(issueKey)) { reject('ticket not linked from the page'); continue; }
    if (!FIELDS.includes(field)) { reject('not a field explain2 checks'); continue; }
    if (field === 'status' || field === 'blocked') value = value.toLowerCase();
    if (field === 'dueDate' && !parseDateValue(value)) { reject('date not understood'); continue; }
    if (field === 'status' && !STATUSES.includes(value)) { reject('status not understood'); continue; }
    if (field === 'blocked' && !BLOCKED.includes(value)) { reject('blocked not understood'); continue; }
    if (field === 'release' && !releaseToken(value)) { reject('release not understood'); continue; }
    if (normalise(quote).length < 8 || !text.includes(normalise(quote))) { reject('quote is not on the page'); continue; }
    if (!valueInQuote(field, value, quote)) { reject('value is not in the quote'); continue; }

    const id = `${issueKey}|${field}|${field === 'release' ? releaseToken(value) : value}`;
    if (seen.has(id)) continue;
    seen.add(id);
    kept.push({ id, issueKey, field, value, quote });
  }
  return { claims: kept, rejected };
}

/* ── Comparing with Jira ──────────────────────────────────────────────────── */

/** The plain status word for a ticket, from its anchors. */
export function statusWord(anchors) {
  if (/hold|paused|blocked/i.test(anchors?.status || '')) return 'on hold';
  const cat = String(anchors?.statusCategory || '').toLowerCase();
  if (cat === 'done') return 'done';
  if (cat === 'in progress') return 'in progress';
  return 'not started';
}

const FIELD_LABEL = { dueDate: 'Due date', release: 'Release', status: 'Status', blocked: 'Blocked' };
export const fieldLabel = (f) => FIELD_LABEL[f] || f;

/**
 * Compares one claim with the ticket's current Jira anchors (see anchors.js).
 * Returns { state: 'match' | 'mismatch' | 'unknown', page, jira } with both
 * sides written the way people say them.
 */
export function compareClaim(claim, anchors) {
  if (!anchors) return { state: 'unknown', page: claim.value, jira: 'could not be read' };
  switch (claim.field) {
    case 'dueDate': {
      const p = parseDateValue(claim.value);
      const due = anchors.dueDate;
      const page = describeDate(claim.value);
      if (!due) return { state: 'mismatch', page, jira: 'no due date' };
      const ok = due >= p.from && due <= p.to;
      return { state: ok ? 'match' : 'mismatch', page, jira: humanDates(due) };
    }
    case 'release': {
      const versions = anchors.fixVersions || [];
      const ok = versions.some((v) => releaseToken(v) === releaseToken(claim.value));
      return { state: ok ? 'match' : 'mismatch', page: claim.value, jira: versions.length ? versions.join(', ') : 'no release' };
    }
    case 'status': {
      const now = statusWord(anchors);
      // Show Jira's own status name only when it adds something ("on hold (Paused)").
      const jira = normalise(anchors.status) === now || !anchors.status ? now : `${now} (${anchors.status})`;
      return { state: now === claim.value ? 'match' : 'mismatch', page: claim.value, jira };
    }
    case 'blocked': {
      const open = anchors.blockers || [];
      const now = open.length ? 'blocked' : 'not blocked';
      return {
        state: now === claim.value ? 'match' : 'mismatch',
        page: claim.value,
        jira: open.length ? `blocked by ${open.map((b) => b.key).join(', ')}` : 'not blocked',
      };
    }
    default:
      return { state: 'unknown', page: claim.value, jira: '' };
  }
}

/** Re-checks every claim on a page against fresh anchors (keyed by issue key). */
export function checkClaims(claims, anchorsByKey, now = new Date()) {
  return (claims || []).map((c) => ({ ...c, check: compareClaim(c, anchorsByKey[c.issueKey]), checkedAt: now.toISOString() }));
}

/* ── Acting on a mismatch ─────────────────────────────────────────────────── */

/**
 * What "make Jira match the page" would change, or null when explain2 should
 * not do it in one click (status and blockers need a person in Jira; a month
 * or quarter is not a due date).
 */
export function jiraFixFor(claim) {
  if (claim?.field === 'dueDate') {
    const p = parseDateValue(claim.value);
    return p?.precision === 'day' ? { field: 'dueDate', value: p.from, label: `Set the due date to ${humanDates(p.from)}` } : null;
  }
  if (claim?.field === 'release') return { field: 'release', value: claim.value, label: `Set the release to ${claim.value}` };
  return null;
}

/** The release in a project's list that a page's wording refers to. */
export const findVersion = (versions, name) => (versions || []).find((v) => releaseToken(v.name) === releaseToken(name)) || null;

/** What Jira records, as the end of a sentence: "it is blocked by POP-6". */
export function jiraSays(claim) {
  const j = claim.check?.jira || 'something else';
  switch (claim.field) {
    case 'dueDate':
      return j === 'no due date' ? 'it has no due date' : `it is due on ${j}`;
    case 'release':
      return j === 'no release' ? 'it is not in a release' : `it is in ${j}`;
    case 'status':
      return `it is ${j}`;
    case 'blocked':
      return `it is ${j}`;
    default:
      return `it says ${j}`;
  }
}

/** The suggested page comment, filled in by code from the claim and Jira. */
/** A quote as a person reads it: table cells joined with a dot, no stray pipes. */
export const readableQuote = (q) => String(q || '').replace(/^[\s|]+|[\s|]+$/g, '').replace(/\s*\|\s*/g, ' · ');

export function correctionText(claim, summary) {
  const what = summary ? `${claim.issueKey} (${summary})` : claim.issueKey;
  return (
    `This page says “${readableQuote(claim.quote)}” about ${what}, but in Jira ${jiraSays(claim)}. ` +
    'Could the page be updated, or Jira corrected if the page is right?'
  );
}

/** Ids of claims that did not mismatch before and do now, leaving out ignored ones. */
export function newMismatches(before, after, dismissed = {}) {
  const was = new Map((before || []).map((c) => [c.id, c.check?.state]));
  return (after || []).filter((c) => c.check?.state === 'mismatch' && was.has(c.id) && was.get(c.id) !== 'mismatch' && !dismissed[c.id]).map((c) => c.id);
}

/** Plain text and HTML for a page Storage-format comment. */
export const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
