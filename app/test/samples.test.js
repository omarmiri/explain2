import { test } from 'node:test';
import assert from 'node:assert/strict';
import { POP } from '../src/lib/samples/pop';
import { TWS } from '../src/lib/samples/tws';
import { extractIssueKeys, storageToText } from '../src/lib/claims';

const facts = (def, keys) =>
  Object.fromEntries(
    def.issues.map((i) => [keys[i.id], { dueDate: '2027-01-20', fixVersions: i.version ? [i.version] : [], status: i.status || 'To Do', blockers: [] }])
  );

for (const def of [POP, TWS]) {
  test(`${def.id}: every reference names a ticket and a release the sample creates`, () => {
    const ids = new Set(def.issues.map((i) => i.id));
    const versions = new Set(def.versions.map((v) => v.name));
    for (const [a, b] of def.blocks) assert.ok(ids.has(a) && ids.has(b), `${a} blocks ${b}`);
    for (const id of [def.lead, ...def.statusIssues]) assert.ok(ids.has(id), id);
    for (const i of def.issues) {
      if (i.parent) assert.ok(ids.has(i.parent), `${i.id} parent`);
      if (i.version) assert.ok(versions.has(i.version), `${i.id} version ${i.version}`);
    }
    assert.equal(new Set(def.issues.map((i) => i.id)).size, def.issues.length);
  });

  test(`${def.id}: the status page links every ticket it reports on`, () => {
    const keys = Object.fromEntries(def.issues.map((i, n) => [i.id, `${def.projectKey}-${n + 1}`]));
    const html = def.statusPage('https://example.atlassian.net', keys, facts(def, keys));
    const linked = extractIssueKeys(html);
    for (const id of def.statusIssues) assert.ok(linked.includes(keys[id]), id);
    assert.ok(storageToText(html).length > 200);
  });
}

test('tws: the roadmap makes the three planted promises', () => {
  const keys = Object.fromEntries(TWS.issues.map((i, n) => [i.id, `TWS-${n + 1}`]));
  const text = storageToText(TWS.statusPage('https://x', keys, facts(TWS, keys)));
  assert.match(text, /Ships in Platform 4\.3/); // Jira: Platform 4.4
  assert.match(text, /Nothing is blocking it/); // Jira: blocked by the soak test
  assert.equal(TWS.issues.find((i) => i.id === 'rack').version, 'Platform 4.4');
  assert.ok(TWS.blocks.some(([a, b]) => a === 'soak' && b === 'batching'));
  assert.equal(TWS.issues.find((i) => i.id === 'tiered').status, 'In Progress'); // the page says Done
});
