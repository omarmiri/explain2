import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { isJiraAdmin } from './access';
import { getIssueRaw, getSiteUrl } from './context';
import { computeAnchors } from './anchors';
import { day } from './samples/util';
import { POP } from './samples/pop';
import { TWS } from './samples/tws';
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

export const SAMPLES = { pop: POP, tws: TWS };
const sampleOf = (id) => SAMPLES[id || 'pop'] || POP;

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

export async function getSampleState(id) {
  return (await kvs.get(sampleOf(id).stateKey)) || null;
}

const NO_CONFLUENCE =
  "explain2 isn't installed on this site's Confluence yet, so it can't create the sample pages. Open the installation link again, add Confluence, then press Load.";

/**
 * Whether explain2 can reach Confluence on this site. The app is installed on
 * Jira first; Confluence is a separate, optional connection that a judge or
 * new admin can easily miss.
 */
export async function confluenceConnected() {
  try {
    const res = await api.asApp().requestConfluence(route`/wiki/api/v2/spaces?limit=1`, { headers: json });
    return res.ok;
  } catch {
    return false;
  }
}

/** What the explain2 page needs to offer every sample. */
export async function getSamples() {
  const out = [];
  for (const def of Object.values(SAMPLES)) {
    out.push({ id: def.id, name: def.name, pitch: def.pitch, pageName: def.pageName, statusTitle: def.statusTitle, state: await getSampleState(def.id), lead: def.lead });
  }
  return out;
}

/* ── Step 1: project and releases ─────────────────────────────────────────── */

async function stepProject(def, accountId) {
  const { projectKey: PROJECT_KEY, projectName: PROJECT_NAME } = def;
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

  const versions = def.versions.map((v) => ({ name: v.name, releaseDate: day(v.offset), description: v.description }));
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

async function createIssue(def, spec, keys, typeIds, accountId) {
  const fields = {
    project: { key: def.projectKey },
    issuetype: typeIds[spec.type] ? { id: typeIds[spec.type] } : { name: spec.type },
    summary: spec.summary,
    description: spec.description,
  };
  if (spec.parent) fields.parent = { key: keys[spec.parent] };
  const optional = {
    priority: spec.priority ? { name: spec.priority } : undefined,
    duedate: spec.due != null ? day(spec.due) : undefined,
    fixVersions: spec.version ? [{ name: spec.version }] : undefined,
    // The person who loaded the sample, not the app: the tickets read as a team's work.
    reporter: accountId ? { accountId } : undefined,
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

async function stepIssues(def, accountId) {
  const state = (await getSampleState(def.id)) || {};
  const keys = { ...(state.issues || {}) };

  const meta = await jira(route`/rest/api/3/issue/createmeta/${def.projectKey}/issuetypes`);
  const typeIds = Object.fromEntries(((meta.body?.issueTypes || meta.body?.values) || []).map((t) => [t.name, t.id]));

  for (const spec of def.issues) {
    if (keys[spec.id]) continue; // already created in an earlier run
    keys[spec.id] = await createIssue(def, spec, keys, typeIds, accountId);
    await kvs.set(def.stateKey, { ...state, issues: keys }); // save progress as we go
  }
  return { issues: keys };
}

/* ── Step 3: workflow states and comments ─────────────────────────────────── */

async function stepWorkflow(def) {
  const state = await getSampleState(def.id);
  const keys = state?.issues || {};
  for (const spec of def.issues) {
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
  // Blocking links, some of which a status page says are not there.
  for (const [blocker, blocked] of def.blocks || []) {
    if (keys[blocker] && keys[blocked]) await ensureBlocks(keys[blocker], keys[blocked]);
  }
  await kvs.set(def.stateKey, state);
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
 * today); explain2's own published comments on the sample tickets removed
 * (the sample's seed comments and anyone else's are kept); the ledger and
 * watched sample pages cleared. The
 * later steps then rewrite the status page and watch it again.
 */
async function stepReset(def, accountId) {
  const state = await getSampleState(def.id);
  const keys = state?.issues || {};
  const sampleKeys = new Set(Object.values(keys));
  const me = (await jira(route`/rest/api/3/myself`)).body?.accountId; // the app's own account
  const seeds = new Set(def.issues.map((i) => i.comment).filter(Boolean));
  const report = { tickets: 0, comments: 0, updates: 0, pages: 0 };

  // Releases: unreleased, dates relative to today.
  const project = await jira(route`/rest/api/3/project/${def.projectKey}`);
  const dates = Object.fromEntries(def.versions.map((v) => [v.name, day(v.offset)]));
  for (const v of project.body?.versions || []) {
    if (!dates[v.name]) continue;
    await jira(route`/rest/api/3/version/${v.id}`, { method: 'PUT', body: JSON.stringify({ released: false, releaseDate: dates[v.name] }) });
  }

  for (const spec of def.issues) {
    const key = keys[spec.id];
    if (!key) continue;
    const fields = { duedate: spec.due != null ? day(spec.due) : null, fixVersions: spec.version ? [{ name: spec.version }] : [] };
    const r = await jira(route`/rest/api/2/issue/${key}`, { method: 'PUT', body: JSON.stringify({ fields }) });
    if (r.ok) report.tickets++;
    // Tickets from before the reporter was set: hand them to the person resetting. Best effort.
    if (accountId) await jira(route`/rest/api/2/issue/${key}`, { method: 'PUT', body: JSON.stringify({ fields: { reporter: { accountId } } }) });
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

  // Watched pages about the sample. (Comments explain2 added to a page stay:
  // removing them needs Confluence comment scopes the app does not ask for.)
  for (const p of await allWatched()) {
    if (!(p.issueKeys || []).length || !p.issueKeys.every((k) => sampleKeys.has(k))) continue;
    await unwatch(p.pageId);
    report.pages++;
  }

  console.log('sample reset', def.id, JSON.stringify(report));
  return report;
}

/* ── Step 4: Confluence space and pages ───────────────────────────────────── */

async function stepConfluence(def, accountId) {
  const { spaceKey: SPACE_KEY, spaceName: SPACE_NAME } = def;
  const state = await getSampleState(def.id);
  const keys = state?.issues;
  if (!keys?.[def.lead]) throw new Error('Create the Jira issues first.');

  // Confluence REST v2 (the v1 space endpoints are retired).
  const existing = await confluence(route`/wiki/api/v2/spaces?keys=${SPACE_KEY}`).catch(() => ({ ok: false }));
  if (!existing.ok) throw new Error(NO_CONFLUENCE);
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
  for (const p of def.pages(keys)) {
    const found = await confluence(route`/wiki/api/v2/pages?space-id=${spaceId}&title=${p.title}`);
    if (found.body?.results?.length) {
      urls.push(found.body.results[0]._links?.webui);
      await giveToLoader(found.body.results[0].id, accountId);
      continue;
    }
    const r = await confluence(route`/wiki/api/v2/pages`, {
      method: 'POST',
      body: JSON.stringify({ spaceId, status: 'current', title: p.title, body: { representation: 'storage', value: p.body } }),
    });
    if (!r.ok) throw new Error(`Could not create page "${p.title}": ${errText(r)}`);
    urls.push(r.body?._links?.webui);
    await giveToLoader(r.body?.id, accountId);
  }
  await kvs.set(def.stateKey, { ...state, spaceKey: SPACE_KEY, loadedAt: new Date().toISOString() });
  return { spaceKey: SPACE_KEY };
}

/**
 * Makes the person who loaded the sample the page's owner, so the page reads
 * as theirs and they are the one explain2 tells about mismatches. Pages are
 * created as the app, and only an update can set the owner. Best effort.
 */
async function giveToLoader(pageId, accountId) {
  if (!pageId || !accountId) return;
  const cur = await confluence(route`/wiki/api/v2/pages/${pageId}?body-format=storage`);
  if (!cur.ok || cur.body?.ownerId === accountId) return;
  const r = await confluence(route`/wiki/api/v2/pages/${pageId}`, {
    method: 'PUT',
    body: JSON.stringify({
      id: String(pageId),
      status: 'current',
      title: cur.body.title,
      body: { representation: 'storage', value: cur.body.body?.storage?.value || '' },
      version: { number: (cur.body.version?.number || 1) + 1, message: 'Owner: the person who loaded the sample' },
      ownerId: accountId,
    }),
  });
  if (!r.ok) console.warn(`sample page ${pageId}: owner not set (${errText(r)})`);
}

/* ── Step 5: a weekly status page for explain2 to watch ───────────────────── */

async function stepStatusPage(def, accountId) {
  const { spaceKey: SPACE_KEY, statusTitle: STATUS_TITLE } = def;
  const state = await getSampleState(def.id);
  const keys = state?.issues;
  if (!keys?.[def.lead]) throw new Error('Create the Jira issues first.');
  const facts = {};
  const site = await getSiteUrl();
  for (const id of def.statusIssues) {
    const raw = await getIssueRaw(keys[id]);
    facts[keys[id]] = computeAnchors(raw);
  }
  const body = def.statusPage(site, keys, facts);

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
  await giveToLoader(pageId, accountId);
  await kvs.set(def.stateKey, { ...state, statusPageId: String(pageId) });
  return { statusPageId: String(pageId) };
}

export async function runSampleStep(step, accountId, sampleId) {
  if (!(await isJiraAdmin(accountId))) throw new Error('Only Jira administrators can load the sample project.');
  const def = sampleOf(sampleId);
  switch (step) {
    case 'reset':
      return stepReset(def, accountId);
    case 'project':
      return stepProject(def, accountId);
    case 'issues':
      return stepIssues(def, accountId);
    case 'workflow':
      return stepWorkflow(def);
    case 'confluence':
      return stepConfluence(def, accountId);
    case 'status':
      return stepStatusPage(def, accountId);
    default:
      throw new Error(`Unknown step ${step}`);
  }
}
