import api, { route } from '@forge/api';

/**
 * Explicit permission checks.
 *
 * explain2 calls Atlassian APIs as the app (no per-user OAuth consent prompt), so
 * it must never rely on the API to filter by user. Every read that is shown to
 * a person, and every write made for them, is checked here against that
 * person's own Jira / Confluence permissions first. All checks fail closed.
 *
 * (The bulk /rest/api/3/permissions/check endpoint only accepts another user's
 * accountId from Jira admins and Connect apps, so these use the user-search
 * permission endpoints, which a Forge app may call.)
 */

const json = { Accept: 'application/json', 'Content-Type': 'application/json' };

async function jiraGet(r) {
  const res = await api.asApp().requestJira(r, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Permission check failed (HTTP ${res.status})`);
  return res.json();
}

/** True if the user (and only that user) appears in a user-search result. */
const includesUser = (users, accountId) => Array.isArray(users) && users.some((u) => u.accountId === accountId);

/** Runs fn over items with limited parallelism. */
async function eachLimited(items, limit, fn) {
  let i = 0;
  const worker = async () => {
    while (i < items.length) await fn(items[i++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** True if the user may browse the issue (respects issue security levels). */
export async function canBrowseKey(accountId, issueKey) {
  if (!accountId || !issueKey) return false;
  try {
    const users = await jiraGet(route`/rest/api/3/user/viewissue/search?issueKey=${issueKey}&accountId=${accountId}&maxResults=1`);
    return includesUser(users, accountId);
  } catch {
    return false;
  }
}

/** Returns the subset of issue ids the user may browse (as strings). */
export async function browsableIssueIds(accountId, issueIds) {
  const ids = [...new Set(issueIds.filter(Boolean).map(String))];
  const allowed = new Set();
  if (!accountId || !ids.length) return allowed;

  // The permission lookup takes issue keys; map ids to keys first.
  const keyById = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100);
    const res = await api.asApp().requestJira(route`/rest/api/3/search/jql`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ jql: `id in (${batch.join(',')})`, fields: ['summary'], maxResults: 100 }),
    });
    if (!res.ok) continue; // fail closed
    for (const issue of (await res.json()).issues || []) keyById.set(String(issue.id), issue.key);
  }

  await eachLimited([...keyById.entries()], 5, async ([id, key]) => {
    if (await canBrowseKey(accountId, key)) allowed.add(id);
  });
  return allowed;
}

/** Throws unless the user may browse this issue. */
export async function assertCanBrowse(accountId, issueKey) {
  if (!(await canBrowseKey(accountId, issueKey))) throw new Error('You do not have permission to view this issue.');
}

/** True if the user may add comments to the issue. */
export async function canComment(accountId, issueKey) {
  try {
    const users = await jiraGet(
      route`/rest/api/3/user/permission/search?permissions=ADD_COMMENTS&issueKey=${issueKey}&accountId=${accountId}&maxResults=1`
    );
    return includesUser(users, accountId);
  } catch {
    return false;
  }
}

/** True if the user is a Jira administrator. */
// Jira Cloud grants "Administer Jira" to these groups by default. A Forge app
// cannot query another user's global permissions directly (the user permission
// search needs a project or issue), so admin status is read from group
// membership. Fails closed: a custom admin group is not recognised.
const ADMIN_GROUP = /^(site-admins|jira-admins(-.+)?|administrators|org-admins)$/i;

export async function isJiraAdmin(accountId) {
  try {
    const groups = await jiraGet(route`/rest/api/3/user/groups?accountId=${accountId}`);
    return Array.isArray(groups) && groups.some((g) => ADMIN_GROUP.test(g.name || ''));
  } catch {
    return false;
  }
}

/** True if the user may read the Confluence page. */
export async function canReadPage(accountId, pageId) {
  try {
    const res = await api.asApp().requestConfluence(route`/wiki/rest/api/content/${pageId}/permission/check`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ subject: { type: 'user', identifier: accountId }, operation: 'read' }),
    });
    if (!res.ok) {
      console.warn(`canReadPage ${pageId}: HTTP ${res.status}`);
      return false;
    }
    return (await res.json()).hasPermission === true;
  } catch {
    return false;
  }
}

/** True if the user may edit the Confluence page (required to post a correction on it). */
export async function canEditPage(accountId, pageId) {
  try {
    const res = await api.asApp().requestConfluence(route`/wiki/rest/api/content/${pageId}/permission/check`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ subject: { type: 'user', identifier: accountId }, operation: 'update' }),
    });
    return res.ok && (await res.json()).hasPermission === true;
  } catch {
    return false;
  }
}

/** True if the user may edit the issue's fields. */
export async function canEditIssue(accountId, issueKey) {
  try {
    const users = await jiraGet(
      route`/rest/api/3/user/permission/search?permissions=EDIT_ISSUES&issueKey=${issueKey}&accountId=${accountId}&maxResults=1`
    );
    return includesUser(users, accountId);
  } catch {
    return false;
  }
}
