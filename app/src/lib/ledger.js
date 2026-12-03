import { kvs, WhereConditions } from '@forge/kvs';
import { diffAnchors, healthOf } from './anchors';

/**
 * The stakeholder-update ledger.
 *
 * A "statement" is a translation someone chose to publish. We keep:
 *  - who it was written for and by whom,
 *  - the anchors (facts) it rested on when published,
 *  - the current drift against the live issue, and its health.
 *
 * Keys: stmt:<ISSUE-KEY>:<timestamp>
 */

const PREFIX = 'stmt:';

export async function saveStatement(statement) {
  const id = `${statement.issueKey}:${Date.now()}`;
  const record = { ...statement, id, createdAt: new Date().toISOString(), drift: [], health: 'fresh' };
  await kvs.set(`${PREFIX}${id}`, record);
  return record;
}

export async function getStatement(id) {
  return kvs.get(`${PREFIX}${id}`);
}

export async function putStatement(record) {
  await kvs.set(`${PREFIX}${record.id}`, record);
  return record;
}

/** All statements whose key starts with a prefix, following pagination. */
async function queryAll(prefix) {
  const out = [];
  let cursor;
  do {
    let q = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(100);
    if (cursor) q = q.cursor(cursor);
    const page = await q.getMany();
    out.push(...page.results.map((r) => r.value));
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}

export async function statementsForIssue(issueKey) {
  // Trailing colon so PROJ-1 does not match PROJ-12.
  return (await queryAll(`${PREFIX}${issueKey}:`)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function allStatements() {
  return (await queryAll(PREFIX)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * Re-checks one statement against current anchors and stores the result.
 * Corrected statements are left alone: they were superseded on purpose.
 */
export async function refreshStatement(record, currentAnchors) {
  if (record.status === 'corrected') return record;
  const drift = diffAnchors(record.anchors, currentAnchors);
  const health = healthOf(drift);
  const changed = health !== record.health || JSON.stringify(drift) !== JSON.stringify(record.drift);
  if (!changed) return record;
  const updated = {
    ...record,
    drift,
    health,
    driftDetectedAt: health === 'fresh' ? null : record.driftDetectedAt || new Date().toISOString(),
  };
  await putStatement(updated);
  return updated;
}
