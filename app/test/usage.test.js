import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { llmChat, getUsage, recordUsage, assertBudget, tokensIn, dayKey, dailyLimit, BudgetExceededError } from '../src/lib/usage';

const forge = globalThis.__forge;
const DAY = new Date('2026-12-06T10:00:00Z');

beforeEach(() => {
  forge.store.clear();
  delete process.env.EXPLAIN2_DAILY_TOKENS;
});

test('counts tokens whichever naming the provider uses', () => {
  assert.equal(tokensIn({ total_tokens: 900 }), 900);
  assert.equal(tokensIn({ prompt_tokens: 600, completion_tokens: 300 }), 900);
  assert.equal(tokensIn({ input_tokens: 500, output_tokens: 100 }), 600);
  assert.equal(tokensIn(null), 0);
  assert.equal(tokensIn({ prompt_tokens: 'x' }), 0);
});

test('the budget is per UTC day', () => {
  assert.equal(dayKey(new Date('2026-12-06T23:59:59Z')), 'usage:2026-12-06');
  assert.equal(dayKey(new Date('2026-12-07T00:00:00Z')), 'usage:2026-12-07');
});

test('records usage and call count', async () => {
  await recordUsage({ total_tokens: 1000 }, DAY);
  await recordUsage({ total_tokens: 500 }, DAY);
  assert.deepEqual(await getUsage(DAY), { used: 1500, limit: dailyLimit(), calls: 2 });
});

test('refuses once the day is spent, and a new day starts fresh', async () => {
  process.env.EXPLAIN2_DAILY_TOKENS = '1000';
  await recordUsage({ total_tokens: 999 }, DAY);
  await assertBudget(DAY); // still under
  await recordUsage({ total_tokens: 1 }, DAY);
  await assert.rejects(assertBudget(DAY), BudgetExceededError);
  await assertBudget(new Date('2026-12-07T00:00:01Z'));
});

test('a bad limit setting falls back to the default', () => {
  process.env.EXPLAIN2_DAILY_TOKENS = 'lots';
  assert.equal(dailyLimit(), 400_000);
  process.env.EXPLAIN2_DAILY_TOKENS = '-5';
  assert.equal(dailyLimit(), 400_000);
});

test('llmChat records what the call used', async () => {
  forge.chat = async () => ({ usage: { prompt_tokens: 120, completion_tokens: 30 } });
  await llmChat({ model: 'm' });
  const { used, calls } = await getUsage();
  assert.equal(used, 150);
  assert.equal(calls, 1);
});

test('llmChat does not call the model when the budget is spent', async () => {
  process.env.EXPLAIN2_DAILY_TOKENS = '100';
  await recordUsage({ total_tokens: 100 });
  let called = false;
  forge.chat = async () => {
    called = true;
    return {};
  };
  await assert.rejects(llmChat({ model: 'm' }), /AI limit for today/);
  assert.equal(called, false);
});
