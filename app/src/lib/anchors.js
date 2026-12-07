/**
 * Anchors are the facts a stakeholder update rests on. When an update is
 * published, explain2 snapshots them; later it compares the snapshot with the
 * issue as it is now. Any difference means the update may no longer be true.
 *
 * The comparison is always "snapshot vs now" (not a log of events), so if a
 * change is reverted the update becomes accurate again automatically.
 */

const CATEGORY_ORDER = { 'To Do': 0, 'In Progress': 1, Done: 2 };
const BLOCKED_STATUS = /block|on hold|halt|paused/i;

/** Extracts anchors from a raw Jira issue (API v2 or v3 shape). */
export function computeAnchors(raw) {
  const f = raw?.fields || {};
  const blockers = (f.issuelinks || [])
    .filter((l) => l.inwardIssue && /block/i.test(l.type?.inward || ''))
    .map((l) => l.inwardIssue)
    .filter((i) => i.fields?.status?.statusCategory?.key !== 'done')
    .map((i) => ({ key: i.key, summary: i.fields?.summary || '' }));

  return {
    status: f.status?.name || null,
    statusCategory: f.status?.statusCategory?.name || null,
    dueDate: f.duedate || null,
    fixVersions: (f.fixVersions || []).map((v) => v.name).sort(),
    priority: f.priority?.name || null,
    assignee: f.assignee?.displayName || null,
    blockers: blockers.sort((a, b) => a.key.localeCompare(b.key)),
  };
}

const list = (arr) => (arr && arr.length ? arr.join(', ') : 'none');

/**
 * Compares a snapshot with current anchors.
 * Returns drift items: { field, label, was, now, severity, note }.
 * severity "high" = the update is now likely wrong (dates slipped, new blocker,
 * moved backwards); "low" = out of date but not contradicted.
 */
export function diffAnchors(was, now) {
  const drift = [];
  if (!was || !now) return drift;

  // Due date
  if (was.dueDate !== now.dueDate) {
    const slipped = !now.dueDate || (was.dueDate && now.dueDate > was.dueDate);
    drift.push({
      field: 'dueDate',
      label: 'Due date',
      was: was.dueDate || 'none',
      now: now.dueDate || 'none',
      severity: was.dueDate && slipped ? 'high' : 'low',
      note: !now.dueDate ? 'The due date was removed.' : slipped ? 'The due date moved later.' : 'The due date moved earlier.',
    });
  }

  // Release (fix versions)
  const removed = was.fixVersions.filter((v) => !now.fixVersions.includes(v));
  const added = now.fixVersions.filter((v) => !was.fixVersions.includes(v));
  if (removed.length || added.length) {
    drift.push({
      field: 'fixVersions',
      label: 'Release',
      was: list(was.fixVersions),
      now: list(now.fixVersions),
      severity: removed.length ? 'high' : 'low',
      note: removed.length ? `No longer planned for ${removed.join(', ')}.` : `Now also planned for ${added.join(', ')}.`,
    });
  }

  // Blockers
  const wasKeys = was.blockers.map((b) => b.key);
  const nowKeys = now.blockers.map((b) => b.key);
  const newBlockers = now.blockers.filter((b) => !wasKeys.includes(b.key));
  const cleared = was.blockers.filter((b) => !nowKeys.includes(b.key));
  if (newBlockers.length || cleared.length) {
    drift.push({
      field: 'blockers',
      label: 'Blockers',
      was: list(wasKeys),
      now: list(nowKeys),
      severity: newBlockers.length ? 'high' : 'low',
      note: newBlockers.length
        ? `Now blocked by ${newBlockers.map((b) => `${b.key} (${b.summary})`).join(', ')}.`
        : `Blocker cleared: ${cleared.map((b) => b.key).join(', ')}.`,
    });
  }

  // Status
  if (was.status !== now.status) {
    const backwards = (CATEGORY_ORDER[now.statusCategory] ?? 1) < (CATEGORY_ORDER[was.statusCategory] ?? 1);
    const blocked = BLOCKED_STATUS.test(now.status || '');
    drift.push({
      field: 'status',
      label: 'Status',
      was: was.status,
      now: now.status,
      severity: backwards || blocked ? 'high' : 'low',
      note: blocked ? 'The work is now blocked or on hold.' : backwards ? 'The work moved backwards.' : 'The work has progressed.',
    });
  }

  if (was.priority !== now.priority) {
    drift.push({ field: 'priority', label: 'Priority', was: was.priority, now: now.priority, severity: 'low', note: 'Priority changed.' });
  }
  if (was.assignee !== now.assignee) {
    drift.push({ field: 'assignee', label: 'Owner', was: was.assignee || 'unassigned', now: now.assignee || 'unassigned', severity: 'low', note: 'The person doing the work changed.' });
  }
  return drift;
}

/** Health of a statement from its drift list. */
export function healthOf(drift) {
  if (!drift?.length) return 'fresh';
  return drift.some((d) => d.severity === 'high') ? 'wrong' : 'outdated';
}
