import { test } from 'node:test';
import assert from 'node:assert/strict';
import { humanDates } from '../src/lib/dates';

test('writes ISO dates the way people say them', () => {
  assert.equal(humanDates('Due 2027-01-04.'), 'Due 4 January 2027.');
});

test('drops the time part of a timestamp', () => {
  assert.equal(humanDates('Shared 2026-12-03T21:50:00Z'), 'Shared 3 December 2026');
  assert.equal(humanDates('at 2026-12-03T21:50:00.123Z'), 'at 3 December 2026');
});

test('rewrites every date in a sentence', () => {
  assert.equal(humanDates('Moved from 2026-12-21 to 2027-01-04'), 'Moved from 21 December 2026 to 4 January 2027');
});

test('leaves impossible months and non-dates alone', () => {
  assert.equal(humanDates('2026-13-01'), '2026-13-01');
  assert.equal(humanDates('Release 2.4, ticket POP-2'), 'Release 2.4, ticket POP-2');
});

test('passes non-strings through untouched', () => {
  assert.equal(humanDates(null), null);
  assert.equal(humanDates(42), 42);
  assert.deepEqual(humanDates(['2027-01-04']), ['2027-01-04']);
});
