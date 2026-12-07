import api, { route, getAppContext } from '@forge/api';
import { browsableIssueIds, canReadPage } from './access';

/**
 * Layer 1 — context retrieval.
 *
 * Collects everything explain2 is allowed to cite for one issue. Every item gets a
 * short source id (J1, J2…, C1, C2…) so the model can cite it and the validator
 * can check the citation really exists.
 *
 * All calls are made as the app (no per-user consent prompt). Anything shown to
 * a person is first filtered through explicit permission checks for that
 * person (see access.js): the issue itself, its parent, linked issues and
 * Confluence pages. Restricted comments are never read into the prompt.
 */

const ISSUE_FIELDS = [
  'summary',
  'description',
  'status',
  'priority',
  'duedate',
  'fixVersions',
  'parent',
  'issuelinks',
  'comment',
  'assignee',
  'labels',
  'issuetype',
  'updated',
].join(',');

const MAX_TEXT = 4000; // characters kept per source, to bound prompt size
const STOP = new Set(
  'that this with from have will into when what which their there about after before under over than then them they were been being also only such each other more most some just like make made does done should could would'.split(' ')
);

function clip(text, max = MAX_TEXT) {
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max)}…[truncated]` : text;
}

/** Very small HTML/storage-format → text conversion for Confluence bodies. */
function stripMarkup(html) {
  return (html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** Significant lowercase terms from a piece of text. */
function terms(text) {
  return [
    ...new Set(
      (text || '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
        .split(/\s+/)
        .filter((w) => w.length > 3 && !STOP.has(w))
    ),
  ];
}

/** Reads a raw issue. `as` is 'user' (default) or 'app'. */
export async function getIssueRaw(issueKey) {
  const requester = api.asApp();
  // API v2 returns description and comments as plain wiki text, which is
  // easier to feed a model than v3's ADF JSON.
  const res = await requester.requestJira(route`/rest/api/2/issue/${issueKey}?fields=${ISSUE_FIELDS}`);
  if (!res.ok) throw new Error(`Could not read ${issueKey} (HTTP ${res.status})`);
  return res.json();
}

/** Compact, citable summary of an issue's facts. */
function describeIssue(issue, siteUrl, allowed) {
  const f = issue.fields || {};
  const links = (f.issuelinks || [])
    .map((l) => {
      const other = l.outwardIssue || l.inwardIssue;
      if (other && allowed && !allowed.has(String(other.id))) return null; // user cannot see that issue
      const verb = l.outwardIssue ? l.type?.outward : l.type?.inward;
      return other ? `${verb} ${other.key} (${other.fields?.status?.name || 'unknown status'}): ${other.fields?.summary || ''}` : null;
    })
    .filter(Boolean);

  const comments = (f.comment?.comments || [])
    .filter((c) => !c.visibility) // skip comments restricted to a role or group
    .slice(-5)
    .map((c) => `- ${c.author?.displayName || 'someone'} (${c.created?.slice(0, 10)}): ${clip(c.body, 600)}`);

  return {
    key: issue.key,
    url: `${siteUrl}/browse/${issue.key}`,
    title: f.summary,
    description: f.description || '',
    facts: {
      type: f.issuetype?.name,
      status: f.status?.name,
      statusCategory: f.status?.statusCategory?.name,
      priority: f.priority?.name,
      dueDate: f.duedate || null,
      fixVersions: (f.fixVersions || []).map((v) => v.name),
      assignee: f.assignee?.displayName || null,
      labels: f.labels || [],
      parent: f.parent ? `${f.parent.key}: ${f.parent.fields?.summary || ''}` : null,
      updated: f.updated,
    },
    text: [
      `Summary: ${f.summary}`,
      `Description:\n${clip(f.description) || '(no description)'}`,
      links.length ? `Links:\n${links.join('\n')}` : 'Links: none',
      comments.length ? `Recent comments:\n${comments.join('\n')}` : 'Comments: none',
    ].join('\n\n'),
  };
}

/**
 * The site's own address (https://example.atlassian.net). Calls made as the
 * app return `self` links on api.atlassian.com, which people cannot open, so
 * the address comes from Jira's server info instead.
 */
let siteUrlCache;
export async function getSiteUrl() {
  if (siteUrlCache) return siteUrlCache;
  try {
    const res = await api.asApp().requestJira(route`/rest/api/3/serverInfo`, { headers: { Accept: 'application/json' } });
    if (res.ok) siteUrlCache = String((await res.json()).baseUrl || '').replace(/\/$/, '');
  } catch {
    // fall through
  }
  return siteUrlCache || '';
}

/**
 * The full address of explain2's own page in Jira, for links people can open
 * (Rovo answers). Empty if the app context is not available.
 */
export async function explain2PageUrl() {
  try {
    const ctx = getAppContext();
    const appId = ctx?.appAri?.appId;
    const envId = ctx?.environmentAri?.environmentId;
    const site = await getSiteUrl();
    return appId && envId && site ? `${site}/jira/apps/${appId}/${envId}` : '';
  } catch {
    return '';
  }
}

async function cqlSearch(cql, limit) {
  const res = await api.asApp().requestConfluence(route`/wiki/rest/api/search?cql=${cql}&limit=${limit}`);
  if (!res.ok) throw new Error(`Confluence search failed (HTTP ${res.status})`);
  return res.json();
}

/**
 * Finds Confluence pages about this issue.
 *  1. Pages that mention the issue key or its parent's key — strong evidence.
 *  2. Pages that match the summary's key words — kept only if the title or
 *     excerpt shares at least two significant terms with the issue.
 * Failure is non-fatal: explain2 still works on Jira alone and reports the gap.
 */
async function searchConfluence(issue, parentKey, accountId) {
  const keys = [issue.key, parentKey].filter(Boolean);
  const keyCql = `type = page AND (${keys.map((k) => `text ~ "\\"${k}\\""`).join(' OR ')}) ORDER BY lastmodified DESC`;
  const issueTerms = terms(`${issue.title} ${issue.description.slice(0, 400)}`);
  const words = terms(issue.title).slice(0, 5).join(' ');

  const seen = new Map();
  let base = '';
  const strong = await cqlSearch(keyCql, 4);
  base = strong._links?.base || base;
  for (const r of strong.results || []) {
    if (r.content?.id && (await canReadPage(accountId, r.content.id))) seen.set(r.content.id, { r, why: 'mentions the issue' });
  }

  if (words && seen.size < 3) {
    const loose = await cqlSearch(`type = page AND text ~ "${words.replace(/"/g, '')}" ORDER BY lastmodified DESC`, 6);
    base = loose._links?.base || base;
    for (const r of loose.results || []) {
      const id = r.content?.id;
      if (!id || seen.has(id)) continue;
      const hay = `${r.content?.title || r.title} ${stripMarkup(r.excerpt)}`.toLowerCase();
      const overlap = issueTerms.filter((t) => hay.includes(t)).length;
      if (overlap >= 2 && (await canReadPage(accountId, id))) seen.set(id, { r, why: `shares ${overlap} key terms` });
      if (seen.size >= 3) break;
    }
  }

  const pages = [];
  for (const [id, { r, why }] of seen) {
    let body = stripMarkup(r.excerpt);
    const pageRes = await api.asApp().requestConfluence(route`/wiki/api/v2/pages/${id}?body-format=storage`);
    if (pageRes.ok) {
      const page = await pageRes.json();
      body = stripMarkup(page.body?.storage?.value) || body;
    }
    pages.push({
      title: r.content?.title || r.title,
      url: `${base}${r.url || r.content?._links?.webui || ''}`,
      text: clip(body),
      why,
    });
  }
  return pages.slice(0, 3);
}

/**
 * Builds the full, citable context for an issue.
 * Returns { issue, sources: [{id, kind, title, url, text}], gaps: [string] }.
 */
export async function buildContext(issueKey, accountId) {
  const raw = await getIssueRaw(issueKey);
  const f = raw.fields || {};
  // One permission check for the issue, its parent and every linked issue.
  const relatedIds = [raw.id, f.parent?.id, ...(f.issuelinks || []).map((l) => (l.outwardIssue || l.inwardIssue)?.id)];
  const allowed = await browsableIssueIds(accountId, relatedIds);
  if (!allowed.has(String(raw.id))) throw new Error('You do not have permission to view this issue.');

  const siteUrl = await getSiteUrl();
  const issue = describeIssue(raw, siteUrl, allowed);

  const sources = [
    {
      id: 'J1',
      kind: 'jira',
      title: `${issue.key}: ${issue.title}`,
      url: issue.url,
      text: `Fields: ${JSON.stringify(issue.facts)}\n\n${issue.text}`,
    },
  ];
  const gaps = [];

  // Parent (usually the Epic) gives the "why".
  const parentKey = allowed.has(String(f.parent?.id)) ? f.parent.key : null;
  if (parentKey) {
    try {
      const parent = describeIssue(await getIssueRaw(parentKey), siteUrl, allowed);
      sources.push({
        id: 'J2',
        kind: 'jira',
        title: `${parent.key}: ${parent.title}`,
        url: parent.url,
        text: `Fields: ${JSON.stringify(parent.facts)}\n\n${parent.text}`,
      });
    } catch (e) {
      gaps.push(`Could not read parent ${parentKey}.`);
    }
  } else {
    gaps.push(f.parent ? 'You cannot view the parent Epic, so its business goal was not used.' : 'This issue has no parent Epic, so its business goal is not recorded in Jira.');
  }

  try {
    const pages = await searchConfluence(issue, parentKey, accountId);
    pages.forEach((p, i) => sources.push({ id: `C${i + 1}`, kind: 'confluence', ...p }));
    if (!pages.length) gaps.push('No related Confluence documentation was found.');
  } catch (e) {
    gaps.push(`Confluence was not reachable: ${e.message}`);
  }

  if (!raw.fields?.description) gaps.push('The ticket has no description.');

  return { issue, raw, sources, gaps };
}
