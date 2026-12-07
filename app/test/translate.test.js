import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ground, asList, asText, salvageLeakedParams, extractArguments } from '../src/lib/translate';

const SOURCES = [{ id: 'J1' }, { id: 'C1' }];
const claim = (text, kind = 'confirmed', sources = ['J1']) => ({ text, kind, sources });
const run = (t) => ground({ title: 'Safer sign-in', explanation: [], whyItMatters: [], customerImpact: [], risks: [], progress: [], ...t }, SOURCES);

/* ── Grounding: the rules every published sentence passes through ───────── */

test('keeps a confirmed sentence that cites a real source', () => {
  const { translation, stats } = run({ explanation: [claim('Sign-in is being rebuilt.')] });
  assert.deepEqual(translation.explanation[0], { text: 'Sign-in is being rebuilt.', kind: 'confirmed', sources: ['J1'] });
  assert.equal(stats.confirmed, 1);
  assert.equal(stats.downgraded, 0);
});

test('drops citations to sources that were never read', () => {
  const { translation, stats } = run({ explanation: [claim('Mixed.', 'confirmed', ['J1', 'C9', 'X1'])] });
  assert.deepEqual(translation.explanation[0].sources, ['J1']);
  assert.equal(stats.droppedCitations, 2);
});

test('a "confirmed" sentence with no real source is downgraded to inferred', () => {
  const { translation, stats } = run({
    explanation: [claim('Made up.', 'confirmed', ['C9']), claim('No sources.', 'confirmed', [])],
  });
  assert.deepEqual(translation.explanation.map((c) => c.kind), ['inferred', 'inferred']);
  assert.equal(stats.downgraded, 2);
  assert.equal(stats.confirmed, 0);
  assert.equal(stats.inferred, 2);
});

test('unknown kinds are treated as inferred, never confirmed', () => {
  const { translation } = run({ risks: [claim('Hmm.', 'certain')] });
  assert.equal(translation.risks[0].kind, 'inferred');
});

test('counts every sentence across sections', () => {
  const { stats } = run({
    explanation: [claim('a'), claim('b', 'inferred', [])],
    risks: [claim('c')],
    progress: [claim('d', 'confirmed', [])],
  });
  assert.deepEqual(
    { claims: stats.claims, confirmed: stats.confirmed, inferred: stats.inferred, downgraded: stats.downgraded },
    { claims: 4, confirmed: 2, inferred: 2, downgraded: 1 }
  );
});

test('dates in sentences, titles and questions are written in words', () => {
  const { translation } = run({
    title: 'Due 2027-01-04',
    progress: [claim('Moved to 2027-01-18.')],
    missingContext: ['Why did 2026-12-21 slip?'],
  });
  assert.equal(translation.title, 'Due 4 January 2027');
  assert.equal(translation.progress[0].text, 'Moved to 18 January 2027.');
  assert.deepEqual(translation.missingContext, ['Why did 21 December 2026 slip?']);
});

test('strips a trailing ticket key from the title', () => {
  assert.equal(run({ title: 'Safer patient sign-in (POP-2)' }).translation.title, 'Safer patient sign-in');
  assert.equal(run({ title: 'Fix the outage [POP-5]' }).translation.title, 'Fix the outage');
  assert.equal(run({ title: 'Release 2.4 (spring)' }).translation.title, 'Release 2.4 (spring)');
});

/* ── Repairing malformed model output ───────────────────────────────────── */

test('a section sent as a JSON string is parsed', () => {
  const { translation } = run({ explanation: JSON.stringify([claim('From a string.')]) });
  assert.equal(translation.explanation[0].text, 'From a string.');
  assert.equal(translation.explanation[0].kind, 'confirmed');
});

test('a section sent as plain text becomes one inferred sentence', () => {
  const { translation } = run({ whyItMatters: 'It closes a security gap.' });
  assert.deepEqual(translation.whyItMatters, [{ text: 'It closes a security gap.', kind: 'inferred', sources: [] }]);
});

test('a section sent as a single object becomes a one-item list', () => {
  const { translation } = run({ risks: claim('One risk.') });
  assert.equal(translation.risks.length, 1);
});

test('missing sections become empty lists', () => {
  const { translation } = ground({ title: 'x' }, SOURCES);
  assert.deepEqual(translation.explanation, []);
  assert.deepEqual(translation.glossary, []);
  assert.deepEqual(translation.missingContext, []);
});

test('raw tool-call syntax leaked into one field is split back into its fields', () => {
  const leaked = `${JSON.stringify([claim('Patients.')])}</customerImpact>\n<parameter name="risks">${JSON.stringify([claim('A risk.')])}`;
  const { translation } = run({ customerImpact: leaked, risks: [] });
  assert.equal(translation.customerImpact[0].text, 'Patients.');
  assert.equal(translation.risks[0].text, 'A risk.');
});

test('salvage never overwrites a field the model filled properly', () => {
  const t = salvageLeakedParams({ customerImpact: 'a</x>\n<parameter name="risks">b', risks: ['kept'] });
  assert.equal(t.customerImpact, 'a');
  assert.deepEqual(t.risks, ['kept']);
});

test('questions sent as objects become plain text, empty ones are dropped', () => {
  const { translation } = run({ missingContext: [{ question: 'Who owns it?' }, { text: 'When?' }, { other: 'Why?' }, {}, '  ', 'Plain?'] });
  assert.deepEqual(translation.missingContext, ['Who owns it?', 'When?', 'Why?', 'Plain?']);
});

test('glossary keeps only real entries', () => {
  const { translation } = run({ glossary: [{ term: 'PKCE', meaning: 'An extra check.' }, 'junk', null] });
  assert.deepEqual(translation.glossary, [{ term: 'PKCE', meaning: 'An extra check.' }]);
});

test('asList and asText handle the odd shapes directly', () => {
  assert.deepEqual(asList(undefined), []);
  assert.deepEqual(asList('  '), []);
  assert.deepEqual(asList('[1,2]'), [1, 2]);
  assert.deepEqual(asList('[not json'), ['[not json']);
  assert.deepEqual(asList('["a"]</risks>'), ['a']);
  assert.equal(asText(null), '');
  assert.equal(asText(7), '7');
});

/* ── Reading the model's answer ─────────────────────────────────────────── */

const reply = (message) => ({ choices: [{ message }] });

test('reads tool-call arguments sent as a JSON string or an object', () => {
  assert.deepEqual(extractArguments(reply({ tool_calls: [{ function: { arguments: '{"title":"A"}' } }] })), { title: 'A' });
  assert.deepEqual(extractArguments(reply({ tool_calls: [{ function: { arguments: { title: 'B' } } }] })), { title: 'B' });
  assert.deepEqual(extractArguments(reply({ tool_calls: [{ arguments: { title: 'C' } }] })), { title: 'C' });
});

test('falls back to JSON inside a text answer', () => {
  assert.deepEqual(extractArguments(reply({ content: 'Here you go: {"title":"D"} done' })), { title: 'D' });
});

test('an answer with no structured content is an error', () => {
  assert.throws(() => extractArguments(reply({ content: 'Sorry, I cannot.' })), /structured translation/);
  assert.throws(() => extractArguments({}), /structured translation/);
});

test('every reader has a length, and executives get the shortest', async () => {
  const { AUDIENCES } = await import('../src/lib/audiences');
  for (const [key, a] of Object.entries(AUDIENCES)) assert.ok(a.length && a.length.length > 20, key);
  assert.match(AUDIENCES.executive.length, /shortest/i);
});

test('each reader is held to their length, most important first, risks keep two', async () => {
  const { AUDIENCES } = await import('../src/lib/audiences');
  const many = (n) => Array.from({ length: n }, (_, i) => claim(`Sentence ${i + 1}.`));
  const t = ground(
    { title: 'x', explanation: many(5), whyItMatters: many(4), customerImpact: many(4), risks: many(4), progress: many(4) },
    SOURCES,
    AUDIENCES.executive.limits,
  ).translation;
  assert.deepEqual(t.explanation.map((c) => c.text), ['Sentence 1.', 'Sentence 2.']);
  assert.equal(t.whyItMatters.length, 1);
  assert.equal(t.risks.length, 2);
  const pm = ground({ title: 'x', explanation: many(5), whyItMatters: many(4), customerImpact: [], risks: [], progress: many(5) }, SOURCES, AUDIENCES['project-manager'].limits).translation;
  assert.equal(pm.progress.length, 4);
  for (const a of Object.values(AUDIENCES)) assert.ok(a.limits?.explanation && a.limits?.section, a.label);
});
