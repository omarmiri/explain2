import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  pageIdFrom,
  storageToText,
  extractIssueKeys,
  parseDateValue,
  describeDate,
  releaseToken,
  verifyClaims,
  compareClaim,
  statusWord,
  checkClaims,
  jiraFixFor,
  findVersion,
  correctionText,
  readableQuote,
  newMismatches,
  jiraSays,
} from '../src/lib/claims';

const SITE = 'https://example.atlassian.net';
const PAGE = `<p><em>Shared every Friday.</em></p>
<ul>
<li>Patient sign-in (<a href="${SITE}/browse/POP-2">POP-2</a>) is in progress and on track to finish on 4 January 2027. It ships in Release 2.4. Nothing is blocking it.</li>
<li>The fix for registration errors (<a href="${SITE}/browse/POP-5" data-card-appearance="inline">${SITE}/browse/POP-5</a>) is done.</li>
<li>The insurance check (<ac:structured-macro ac:name="jira" ac:schema-version="1"><ac:parameter ac:name="key">POP-4</ac:parameter></ac:structured-macro>) is due in January 2027.</li>
<li>Real-time profile updates (POP-3) ship in Release 2.4.</li>
</ul>
<p>We originally planned sign-in for 21 December 2026.</p>
<p>Pen-test finding SEC-12 must be closed. The steering group meets on 15 December 2026.</p>`;
const TEXT = storageToText(PAGE);
const KEYS = ['POP-2', 'POP-5', 'POP-4', 'POP-3'];

const anchors = (over = {}) => ({
  status: 'In Progress',
  statusCategory: 'In Progress',
  dueDate: '2027-01-04',
  fixVersions: ['Release 2.4'],
  blockers: [],
  ...over,
});

/* ── Reading the page ──────────────────────────────────────────────────── */

test('finds the page id in the links people paste', () => {
  assert.equal(pageIdFrom(`${SITE}/wiki/spaces/POP/pages/98307/Weekly+status`), '98307');
  assert.equal(pageIdFrom(`${SITE}/wiki/spaces/POP/pages/edit-v2/98307`), '98307');
  assert.equal(pageIdFrom(`${SITE}/wiki/pages/viewpage.action?pageId=98307`), '98307');
  assert.equal(pageIdFrom(' 98307 '), '98307');
  assert.equal(pageIdFrom(`${SITE}/browse/POP-2`), null);
  assert.equal(pageIdFrom(''), null);
});

test('page text keeps one block per line and turns ticket links into keys', () => {
  const lines = TEXT.split('\n');
  assert.equal(lines[0], 'Shared every Friday.');
  assert.equal(lines[1], 'Patient sign-in (POP-2) is in progress and on track to finish on 4 January 2027. It ships in Release 2.4. Nothing is blocking it.');
  assert.equal(lines[2], 'The fix for registration errors (POP-5) is done.');
  assert.equal(lines[3], 'The insurance check (POP-4) is due in January 2027.');
});

test('finds tickets in Jira macros, links, smart links and plain text', () => {
  assert.deepEqual(extractIssueKeys(PAGE), ['POP-4', 'POP-2', 'POP-5', 'POP-3', 'SEC-12']);
});

test('decodes entities so quotes match what people see', () => {
  assert.equal(storageToText('<p>Sign-in&nbsp;&amp; tokens &ndash; done&#33;</p>'), 'Sign-in & tokens – done!');
});

/* ── Values ────────────────────────────────────────────────────────────── */

test('dates are understood at the precision the page used', () => {
  assert.deepEqual(parseDateValue('2027-01-04'), { precision: 'day', from: '2027-01-04', to: '2027-01-04' });
  assert.deepEqual(parseDateValue('2027-02'), { precision: 'month', from: '2027-02-01', to: '2027-02-28' });
  assert.deepEqual(parseDateValue('2027-Q1'), { precision: 'quarter', from: '2027-01-01', to: '2027-03-31' });
  assert.equal(parseDateValue('2027-02-30'), null);
  assert.equal(parseDateValue('2027-13'), null);
  assert.equal(parseDateValue('soon'), null);
});

test('dates read the way people say them', () => {
  assert.equal(describeDate('2027-01-04'), '4 January 2027');
  assert.equal(describeDate('2027-01'), 'January 2027');
  assert.equal(describeDate('2027-q2'), 'Q2 2027');
});

test('release names compare on the version, not the wording', () => {
  for (const n of ['Release 2.4', 'release 2.4', 'v2.4', 'Version 2.4', '2.4', 'the release 2.4']) assert.equal(releaseToken(n), '2.4');
  assert.equal(releaseToken('Spring release'), 'spring');
});

/* ── Code checks on what the model returns ────────────────────────────── */

const claim = (issueKey, field, value, quote) => ({ issueKey, field, value, quote });

test('keeps claims whose quote is on the page and contains the value', () => {
  const { claims, rejected } = verifyClaims(
    [
      claim('POP-2', 'dueDate', '2027-01-04', 'on track to finish on 4 January 2027'),
      claim('POP-2', 'release', 'Release 2.4', 'It ships in Release 2.4.'),
      claim('POP-2', 'blocked', 'Not blocked', 'Nothing is blocking it.'),
      claim('POP-5', 'status', 'done', 'The fix for registration errors (POP-5) is done.'),
      claim('POP-4', 'dueDate', '2027-01', 'is due in January 2027'),
    ],
    TEXT,
    KEYS
  );
  assert.equal(rejected.length, 0);
  assert.deepEqual(claims.map((c) => `${c.issueKey} ${c.field} ${c.value}`), [
    'POP-2 dueDate 2027-01-04',
    'POP-2 release Release 2.4',
    'POP-2 blocked not blocked',
    'POP-5 status done',
    'POP-4 dueDate 2027-01',
  ]);
});

test('a quote that is not on the page word for word is dropped', () => {
  const { claims, rejected } = verifyClaims([claim('POP-2', 'dueDate', '2027-01-04', 'will finish by 4 January 2027')], TEXT, KEYS);
  assert.equal(claims.length, 0);
  assert.equal(rejected[0].why, 'quote is not on the page');
});

test('curly quotes, dashes and spacing differences still count as the same words', () => {
  const text = 'Sign-in – it’s due on 4 January 2027.';
  const { claims } = verifyClaims([claim('POP-2', 'dueDate', '2027-01-04', "Sign-in - it's  due on 4 January 2027")], text, ['POP-2']);
  assert.equal(claims.length, 1);
});

test('a value that is not in its own quote is dropped', () => {
  const { claims, rejected } = verifyClaims(
    [
      claim('POP-2', 'dueDate', '2027-02-04', 'on track to finish on 4 January 2027'), // wrong month
      claim('POP-3', 'release', 'Release 2.5', 'Real-time profile updates (POP-3) ship in Release 2.4.'),
    ],
    TEXT,
    KEYS
  );
  assert.equal(claims.length, 0);
  assert.deepEqual(rejected.map((r) => r.why), ['value is not in the quote', 'value is not in the quote']);
});

test('claims about tickets the page does not link are dropped', () => {
  const { claims, rejected } = verifyClaims([claim('POP-9', 'status', 'done', 'The fix for registration errors (POP-5) is done.')], TEXT, KEYS);
  assert.equal(claims.length, 0);
  assert.equal(rejected[0].why, 'ticket not linked from the page');
});

test('unknown fields, statuses and dates are dropped', () => {
  const { claims } = verifyClaims(
    [
      claim('POP-2', 'owner', 'Ana', 'Patient sign-in (POP-2) is in progress'),
      claim('POP-2', 'status', 'nearly there', 'Patient sign-in (POP-2) is in progress'),
      claim('POP-2', 'dueDate', 'soon', 'on track to finish on 4 January 2027'),
      claim('POP-2', 'blocked', 'maybe', 'Nothing is blocking it.'),
    ],
    TEXT,
    KEYS
  );
  assert.equal(claims.length, 0);
});

test('duplicates collapse, and bad input does not throw', () => {
  const twice = claim('POP-5', 'status', 'done', 'is done.');
  assert.equal(verifyClaims([twice, { ...twice }], TEXT, KEYS).claims.length, 1);
  assert.deepEqual(verifyClaims('nonsense', TEXT, KEYS).claims, []);
  assert.deepEqual(verifyClaims([null, 3], TEXT, KEYS).claims, []);
});

/* ── Comparing with Jira ──────────────────────────────────────────────── */

test('a promised day matches only that day', () => {
  const c = { field: 'dueDate', value: '2027-01-04' };
  assert.equal(compareClaim(c, anchors()).state, 'match');
  const slipped = compareClaim(c, anchors({ dueDate: '2027-01-18' }));
  assert.deepEqual(slipped, { state: 'mismatch', page: '4 January 2027', jira: '18 January 2027' });
  assert.equal(compareClaim(c, anchors({ dueDate: null })).jira, 'no due date');
});

test('a promised month or quarter tolerates any day inside it', () => {
  assert.equal(compareClaim({ field: 'dueDate', value: '2027-01' }, anchors({ dueDate: '2027-01-31' })).state, 'match');
  assert.equal(compareClaim({ field: 'dueDate', value: '2027-01' }, anchors({ dueDate: '2027-02-01' })).state, 'mismatch');
  assert.equal(compareClaim({ field: 'dueDate', value: '2027-Q1' }, anchors({ dueDate: '2027-03-31' })).state, 'match');
});

test('release matches any of the ticket’s fix versions', () => {
  assert.equal(compareClaim({ field: 'release', value: 'v2.4' }, anchors({ fixVersions: ['Release 2.4', 'Release 2.5'] })).state, 'match');
  const moved = compareClaim({ field: 'release', value: 'Release 2.4' }, anchors({ fixVersions: ['Release 2.5'] }));
  assert.equal(moved.state, 'mismatch');
  assert.equal(moved.jira, 'Release 2.5');
  assert.equal(compareClaim({ field: 'release', value: '2.4' }, anchors({ fixVersions: [] })).jira, 'no release');
});

test('status words follow the Jira status category, with on hold detected by name', () => {
  assert.equal(statusWord(anchors()), 'in progress');
  assert.equal(statusWord(anchors({ status: 'Done', statusCategory: 'Done' })), 'done');
  assert.equal(statusWord(anchors({ status: 'To Do', statusCategory: 'To Do' })), 'not started');
  assert.equal(statusWord(anchors({ status: 'On Hold', statusCategory: 'In Progress' })), 'on hold');
  const c = compareClaim({ field: 'status', value: 'done' }, anchors());
  assert.deepEqual(c, { state: 'mismatch', page: 'done', jira: 'in progress' });
  assert.equal(compareClaim({ field: 'status', value: 'done' }, anchors({ status: 'In Review' })).jira, 'in progress (In Review)');
});

test('blocked compares with open blockers', () => {
  const blocked = anchors({ blockers: [{ key: 'POP-6' }] });
  assert.deepEqual(compareClaim({ field: 'blocked', value: 'not blocked' }, blocked), { state: 'mismatch', page: 'not blocked', jira: 'blocked by POP-6' });
  assert.equal(compareClaim({ field: 'blocked', value: 'not blocked' }, anchors()).state, 'match');
});

test('a ticket that cannot be read is unknown, never a mismatch', () => {
  assert.equal(compareClaim({ field: 'status', value: 'done' }, undefined).state, 'unknown');
});

test('checkClaims stamps every claim with its result', () => {
  const now = new Date('2026-12-06T09:00:00Z');
  const out = checkClaims([{ issueKey: 'POP-2', field: 'status', value: 'in progress' }], { 'POP-2': anchors() }, now);
  assert.equal(out[0].check.state, 'match');
  assert.equal(out[0].checkedAt, '2026-12-06T09:00:00.000Z');
});

/* ── Acting on a mismatch ─────────────────────────────────────────────── */

test('one-click Jira fixes only for an exact date or a release', () => {
  assert.deepEqual(jiraFixFor({ field: 'dueDate', value: '2027-01-04' }), { field: 'dueDate', value: '2027-01-04', label: 'Set the due date to 4 January 2027' });
  assert.equal(jiraFixFor({ field: 'dueDate', value: '2027-01' }), null); // a month is not a due date
  assert.equal(jiraFixFor({ field: 'release', value: 'Release 2.4' }).label, 'Set the release to Release 2.4');
  assert.equal(jiraFixFor({ field: 'status', value: 'done' }), null);
  assert.equal(jiraFixFor({ field: 'blocked', value: 'not blocked' }), null);
});

test('finds the project release the page means', () => {
  const versions = [{ id: '1', name: 'Release 2.4' }, { id: '2', name: 'Release 2.5' }];
  assert.equal(findVersion(versions, 'v2.5').id, '2');
  assert.equal(findVersion(versions, 'Release 3.0'), null);
});

test('the suggested page comment quotes the page and states what Jira records', () => {
  const c = { issueKey: 'POP-2', field: 'blocked', quote: 'Nothing is blocking it.', check: { jira: 'blocked by POP-6' } };
  assert.equal(
    correctionText(c, 'Safer sign-in'),
    'This page says “Nothing is blocking it.” about POP-2 (Safer sign-in), but in Jira it is blocked by POP-6. Could the page be updated, or Jira corrected if the page is right?'
  );
});

test('what Jira records reads as plain English', () => {
  const say = (field, jira) => jiraSays({ field, check: { jira } });
  assert.equal(say('dueDate', '18 January 2027'), 'it is due on 18 January 2027');
  assert.equal(say('dueDate', 'no due date'), 'it has no due date');
  assert.equal(say('release', 'Release 2.5'), 'it is in Release 2.5');
  assert.equal(say('status', 'in progress'), 'it is in progress');
  assert.equal(say('blocked', 'not blocked'), 'it is not blocked');
});

test('only statements that newly stop matching trigger a notification', () => {
  const at = (id, state) => ({ id, check: { state } });
  const before = [at('a', 'match'), at('b', 'mismatch'), at('c', 'match'), at('d', 'unknown')];
  const after = [at('a', 'mismatch'), at('b', 'mismatch'), at('c', 'mismatch'), at('d', 'mismatch'), at('e', 'mismatch')];
  // b was already wrong, c is ignored, e is new on the page (its author just wrote it)
  assert.deepEqual(newMismatches(before, after, { c: { by: 'x' } }), ['a', 'd']);
});

test('quotes from table rows read without pipes', () => {
  assert.equal(readableQuote('Rack-aware partitioning | TWS-2 | Ships in Platform 4.3 |'), 'Rack-aware partitioning · TWS-2 · Ships in Platform 4.3');
  assert.match(correctionText({ issueKey: 'TWS-2', quote: 'A | TWS-2 | Ships in 4.3 |', field: 'release', check: { jira: 'Platform 4.4' } }), /“A · TWS-2 · Ships in 4\.3”/);
});
