import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeAnchors, diffAnchors, healthOf } from '../src/lib/anchors';

const issue = (fields = {}) => ({
  fields: {
    status: { name: 'In Progress', statusCategory: { name: 'In Progress' } },
    duedate: '2027-01-04',
    fixVersions: [{ name: 'Release 2.4' }],
    priority: { name: 'High' },
    assignee: { displayName: 'Ana' },
    issuelinks: [],
    ...fields,
  },
});
const blockedBy = (key, done = false) => ({
  type: { inward: 'is blocked by' },
  inwardIssue: { key, fields: { summary: `${key} work`, status: { statusCategory: { key: done ? 'done' : 'new' } } } },
});
const anchors = (fields) => computeAnchors(issue(fields));
const base = anchors();

test('computeAnchors reads the facts an update rests on', () => {
  assert.deepEqual(base, {
    status: 'In Progress',
    statusCategory: 'In Progress',
    dueDate: '2027-01-04',
    fixVersions: ['Release 2.4'],
    priority: 'High',
    assignee: 'Ana',
    blockers: [],
  });
});

test('only open "is blocked by" links count as blockers', () => {
  const a = anchors({
    issuelinks: [
      blockedBy('POP-9'),
      blockedBy('POP-6'),
      blockedBy('POP-7', true), // finished: no longer blocks
      { type: { inward: 'relates to' }, inwardIssue: { key: 'POP-8', fields: {} } },
      { type: { inward: 'is blocked by' }, outwardIssue: { key: 'POP-5' } }, // this issue blocks POP-5
    ],
  });
  assert.deepEqual(a.blockers.map((b) => b.key), ['POP-6', 'POP-9']);
});

test('computeAnchors copes with an empty issue', () => {
  const a = computeAnchors({});
  assert.equal(a.dueDate, null);
  assert.deepEqual(a.fixVersions, []);
  assert.deepEqual(a.blockers, []);
});

test('no change means no drift and a fresh update', () => {
  assert.deepEqual(diffAnchors(base, anchors()), []);
  assert.equal(healthOf([]), 'fresh');
});

test('a reverted change makes the update accurate again', () => {
  const slipped = anchors({ duedate: '2027-01-18' });
  assert.equal(diffAnchors(base, slipped).length, 1);
  assert.deepEqual(diffAnchors(base, anchors({ duedate: '2027-01-04' })), []);
});

test('a later due date is high severity: the update is now wrong', () => {
  const [d] = diffAnchors(base, anchors({ duedate: '2027-01-18' }));
  assert.equal(d.field, 'dueDate');
  assert.equal(d.severity, 'high');
  assert.equal(d.was, '2027-01-04');
  assert.equal(d.now, '2027-01-18');
  assert.equal(healthOf([d]), 'wrong');
});

test('an earlier due date is only out of date', () => {
  const drift = diffAnchors(base, anchors({ duedate: '2026-12-28' }));
  assert.equal(drift[0].severity, 'low');
  assert.equal(healthOf(drift), 'outdated');
});

test('a removed due date is high severity', () => {
  const [d] = diffAnchors(base, anchors({ duedate: null }));
  assert.equal(d.now, 'none');
  assert.equal(d.severity, 'high');
});

test('setting a first due date is low severity', () => {
  const noDate = anchors({ duedate: null });
  const [d] = diffAnchors(noDate, base);
  assert.equal(d.severity, 'low');
});

test('dropping out of a release is high, adding a release is low', () => {
  const [moved] = diffAnchors(base, anchors({ fixVersions: [{ name: 'Release 2.5' }] }));
  assert.equal(moved.severity, 'high');
  assert.match(moved.note, /Release 2\.4/);
  const [added] = diffAnchors(base, anchors({ fixVersions: [{ name: 'Release 2.4' }, { name: 'Release 2.5' }] }));
  assert.equal(added.severity, 'low');
});

test('a new blocker is high, a cleared blocker is low', () => {
  const blocked = anchors({ issuelinks: [blockedBy('POP-6')] });
  const [added] = diffAnchors(base, blocked);
  assert.equal(added.field, 'blockers');
  assert.equal(added.severity, 'high');
  assert.match(added.note, /POP-6/);
  const [cleared] = diffAnchors(blocked, base);
  assert.equal(cleared.severity, 'low');
});

test('status: forwards is low, backwards or blocked is high', () => {
  const done = anchors({ status: { name: 'Done', statusCategory: { name: 'Done' } } });
  assert.equal(diffAnchors(base, done)[0].severity, 'low');
  const todo = anchors({ status: { name: 'To Do', statusCategory: { name: 'To Do' } } });
  assert.equal(diffAnchors(base, todo)[0].severity, 'high');
  const onHold = anchors({ status: { name: 'On Hold', statusCategory: { name: 'In Progress' } } });
  assert.equal(diffAnchors(base, onHold)[0].severity, 'high');
});

test('priority and owner changes are noted but low severity', () => {
  const drift = diffAnchors(base, anchors({ priority: { name: 'Low' }, assignee: null }));
  assert.deepEqual(drift.map((d) => [d.field, d.severity]), [
    ['priority', 'low'],
    ['assignee', 'low'],
  ]);
  assert.equal(drift[1].now, 'unassigned');
  assert.equal(healthOf(drift), 'outdated');
});

test('missing snapshots never produce drift', () => {
  assert.deepEqual(diffAnchors(null, base), []);
  assert.deepEqual(diffAnchors(base, undefined), []);
});
