import { chat } from '@forge/llm';
import { kvs } from '@forge/kvs';

/*
 * Forge LLM usage is billed to the app developer, so each installation gets a
 * daily token budget. Every model call goes through llmChat, which refuses to
 * start once the day's budget is spent and records what each call used.
 * The count is best-effort (two calls finishing at once can both read the same
 * total), which is fine for a safety cap.
 */

const DEFAULT_DAILY_TOKENS = 400_000;

export function dailyLimit() {
  const fromEnv = Number(process.env.EXPLAIN2_DAILY_TOKENS);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : DEFAULT_DAILY_TOKENS;
}

/** UTC day, so the budget resets at the same moment for everyone. */
export const dayKey = (now = new Date()) => `usage:${now.toISOString().slice(0, 10)}`;

/** Total tokens in a usage report, whichever naming the provider used. */
export function tokensIn(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  if (Number.isFinite(usage.total_tokens)) return usage.total_tokens;
  const input = usage.prompt_tokens ?? usage.input_tokens ?? 0;
  const output = usage.completion_tokens ?? usage.output_tokens ?? 0;
  return (Number(input) || 0) + (Number(output) || 0);
}

export class BudgetExceededError extends Error {
  constructor() {
    super('explain2 has reached its AI limit for today on this site. It resets at midnight UTC.');
    this.name = 'BudgetExceededError';
  }
}

/** Today's usage: { used, limit, calls }. */
export async function getUsage(now = new Date()) {
  const day = (await kvs.get(dayKey(now))) || { tokens: 0, calls: 0 };
  return { used: day.tokens, limit: dailyLimit(), calls: day.calls };
}

/** Throws BudgetExceededError if today's budget is spent. */
export async function assertBudget(now = new Date()) {
  const { used, limit } = await getUsage(now);
  if (used >= limit) throw new BudgetExceededError();
}

export async function recordUsage(usage, now = new Date()) {
  const key = dayKey(now);
  const day = (await kvs.get(key)) || { tokens: 0, calls: 0 };
  const next = { tokens: day.tokens + tokensIn(usage), calls: day.calls + 1 };
  await kvs.set(key, next);
  return next;
}

/** Forge LLM chat with the daily budget applied. */
export async function llmChat(params) {
  await assertBudget();
  const response = await chat(params);
  await recordUsage(response?.usage);
  return response;
}
