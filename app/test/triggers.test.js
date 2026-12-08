import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkIssueIds } from '../src/lib/links';

test('reads issue ids from a nested issueLink payload', () => {
  assert.deepEqual(linkIssueIds({ issueLink: { sourceIssueId: 10001, destinationIssueId: '10002' } }), ['10001', '10002']);
});

test('reads issue ids from a flat payload', () => {
  assert.deepEqual(linkIssueIds({ id: '5', sourceIssueId: '10001', destinationIssueId: '10002' }), ['10001', '10002']);
});

test('reads issue ids from issue objects, without duplicates or blanks', () => {
  assert.deepEqual(linkIssueIds({ issueLink: { sourceIssue: { id: '7' }, destinationIssue: { id: '8' }, sourceIssueId: '7' } }), ['7', '8']);
  assert.deepEqual(linkIssueIds({}), []);
  assert.deepEqual(linkIssueIds(null), []);
});
