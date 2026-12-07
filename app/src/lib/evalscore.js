import { parseDateValue, releaseToken } from './claims';

/*
 * Scoring the page reader against the labelled test set (evalset.js).
 * Pure code: the model's output is compared with the labels, never judged by
 * another model.
 */

/** Two values for the same field mean the same thing. */
export function sameValue(field, a, b) {
  if (field === 'dueDate') {
    const x = parseDateValue(a);
    const y = parseDateValue(b);
    return Boolean(x && y && x.from === y.from && x.to === y.to);
  }
  if (field === 'release') return releaseToken(a) === releaseToken(b);
  return String(a).toLowerCase() === String(b).toLowerCase();
}

const matches = (claim, [key, field, value]) => claim.issueKey === key && claim.field === field && sameValue(field, claim.value, value);

/**
 * One case: which expected statements were found, which were missed, and
 * which listed statements were not expected (false statements or decoys taken
 * at face value). Optional labels are neither required nor counted as extra.
 */
export function scoreCase(testCase, claims, droppedByCode = 0) {
  const expect = testCase.expect || [];
  const optional = testCase.optional || [];
  const found = claims || [];
  const hit = expect.filter((e) => found.some((c) => matches(c, e)));
  const missed = expect.filter((e) => !found.some((c) => matches(c, e)));
  const extra = found.filter((c) => !expect.some((e) => matches(c, e)) && !optional.some((o) => matches(c, o)));
  return {
    id: testCase.id,
    expected: expect.length,
    listed: found.length - found.filter((c) => optional.some((o) => matches(c, o))).length,
    matched: hit.length,
    missed: missed.map(([k, f, v]) => `${k} ${f} ${v}`),
    extra: extra.map((c) => `${c.issueKey} ${c.field} ${c.value}`),
    decoys: testCase.decoys || 0,
    droppedByCode,
  };
}

const pct = (n, d) => (d ? Math.round((n / d) * 100) : 100);

/** Totals across cases, in the terms the explain2 page shows. */
export function summarise(results) {
  const sum = (k) => results.reduce((n, r) => n + (r[k] || 0), 0);
  const expected = sum('expected');
  const matched = sum('matched');
  const listed = sum('listed');
  const extra = results.reduce((n, r) => n + r.extra.length, 0);
  return {
    cases: results.length,
    expected,
    matched,
    listed,
    extra,
    decoys: sum('decoys'),
    droppedByCode: sum('droppedByCode'),
    recall: pct(matched, expected), // of the statements on the pages, how many were found
    precision: pct(listed - extra, listed), // of the statements listed, how many were right
  };
}
