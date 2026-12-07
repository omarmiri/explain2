import { kvs } from '@forge/kvs';
import { extractClaims } from './pages';
import { MODEL } from './translate';
import { EVAL_CASES, EDITED_AT } from './evalset';
import { scoreCase, summarise } from './evalscore';

/*
 * "Run the checks": reads every page in the labelled test set with the same
 * code path watched pages use (model listing + code checks), then scores the
 * result in code. The last run is kept so everyone can see it.
 */

const KEY = 'eval:last';

export async function runEval(by) {
  const results = [];
  for (const c of EVAL_CASES) {
    const tickets = Object.fromEntries(Object.entries(c.tickets).map(([k, summary]) => [k, { summary }]));
    try {
      const { claims, rejected } = await extractClaims({ title: c.title, storage: c.text, editedAt: EDITED_AT }, tickets);
      results.push(scoreCase(c, claims, rejected.length));
    } catch (e) {
      results.push({ ...scoreCase(c, []), error: e.message || String(e) });
    }
  }
  const record = { at: new Date().toISOString(), by, model: MODEL, summary: summarise(results), results };
  await kvs.set(KEY, record);
  console.log(`eval: ${JSON.stringify(record.summary)}`);
  return record;
}

export const lastEval = () => kvs.get(KEY);
