import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sameValue, scoreCase, summarise } from '../src/lib/evalscore';
import { EVAL_CASES } from '../src/lib/evalset';
import { FIELDS, STATUSES, BLOCKED, parseDateValue, releaseToken, storageToText, verifyClaims, extractIssueKeys } from '../src/lib/claims';

const claim = (issueKey, field, value) => ({ issueKey, field, value });

test('values compare by meaning, not wording', () => {
  assert.ok(sameValue('dueDate', '2027-01', '2027-01'));
  assert.ok(!sameValue('dueDate', '2027-01', '2027-01-15')); // a month is not a day
  assert.ok(sameValue('release', 'v2.4', 'Release 2.4'));
  assert.ok(sameValue('status', 'Done', 'done'));
  assert.ok(!sameValue('dueDate', 'soon', 'soon'));
});

test('a case scores found, missed and extra statements', () => {
  const c = { id: 'x', expect: [['A-1', 'status', 'done'], ['A-1', 'release', '2.4']], optional: [['A-2', 'dueDate', '2027-01-01']], decoys: 2 };
  const r = scoreCase(c, [claim('A-1', 'status', 'done'), claim('A-2', 'dueDate', '2027-01-01'), claim('A-3', 'blocked', 'blocked')], 1);
  assert.deepEqual(r, {
    id: 'x',
    expected: 2,
    listed: 2, // the optional one does not count either way
    matched: 1,
    missed: ['A-1 release 2.4'],
    extra: ['A-3 blocked blocked'],
    decoys: 2,
    droppedByCode: 1,
  });
});

test('totals give recall and precision', () => {
  const s = summarise([
    { expected: 4, matched: 4, listed: 4, extra: [], decoys: 0, droppedByCode: 0 },
    { expected: 2, matched: 1, listed: 2, extra: ['x'], decoys: 3, droppedByCode: 2 },
  ]);
  assert.deepEqual(s, { cases: 2, expected: 6, matched: 5, listed: 6, extra: 1, decoys: 3, droppedByCode: 2, recall: 83, precision: 83 });
  assert.equal(summarise([{ expected: 0, matched: 0, listed: 0, extra: [], decoys: 2 }]).precision, 100);
});

/* ── The test set itself must be sound ─────────────────────────────────── */

test('every label names a linked ticket, a known field and a value code understands', () => {
  for (const c of EVAL_CASES) {
    const keys = extractIssueKeys(c.text);
    for (const [key, field, value] of [...c.expect, ...(c.optional || [])]) {
      const where = `${c.id}: ${key} ${field} ${value}`;
      assert.ok(Object.hasOwn(c.tickets, key), `${where} — ticket not in the case`);
      assert.ok(keys.includes(key), `${where} — ticket not on the page`);
      assert.ok(FIELDS.includes(field), `${where} — field`);
      if (field === 'dueDate') assert.ok(parseDateValue(value), `${where} — date`);
      if (field === 'status') assert.ok(STATUSES.includes(value), `${where} — status`);
      if (field === 'blocked') assert.ok(BLOCKED.includes(value), `${where} — blocked`);
      if (field === 'release') assert.ok(releaseToken(value), `${where} — release`);
    }
  }
});

test('case ids are unique and there is a mix of decoys and statements', () => {
  const ids = EVAL_CASES.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(EVAL_CASES.reduce((n, c) => n + c.expect.length, 0) >= 25);
  assert.ok(EVAL_CASES.reduce((n, c) => n + (c.decoys || 0), 0) >= 8);
});

test('a one-word table cell is quoted as its row, tied to the row ticket', () => {
  const text = storageToText(EVAL_CASES.find((c) => c.id === 'roadmap-table').text);
  const keys = ['APP-1', 'APP-2', 'APP-3', 'APP-6'];
  const { claims } = verifyClaims(
    [
      { issueKey: 'APP-2', field: 'status', value: 'done', quote: 'Done' },
      { issueKey: 'APP-6', field: 'status', value: 'done', quote: 'Done' },
    ],
    text,
    keys
  );
  assert.equal(claims.length, 2);
  assert.match(claims[0].quote, /^Faster registration \| APP-2 \| .* \| Done$/);
  assert.match(claims[1].quote, /^Text reminders \| APP-6 \|/);
  // "Done" is in two rows, but neither names APP-1: no row to fall back on.
  assert.equal(verifyClaims([{ issueKey: 'APP-1', field: 'status', value: 'done', quote: 'Done' }], text, keys).claims.length, 0);
});

test('a quote may run across table cells', () => {
  const text = storageToText(EVAL_CASES.find((c) => c.id === 'table').text);
  const { claims } = verifyClaims([{ issueKey: 'APP-4', field: 'dueDate', value: '2027-01-18', quote: 'APP-4 profile sync In progress 18 January 2027' }], text, ['APP-4']);
  assert.equal(claims.length, 1);
});
