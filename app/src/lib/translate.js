import { llmChat } from './usage';
import { AUDIENCES, normaliseAudience } from './audiences';
import { buildContext } from './context';
import { humanDates } from './dates';

/**
 * Layers 2–4 — audience understanding, translation, grounding.
 *
 * The model must answer through a single tool call ("submit_translation"), which
 * gives us structured JSON. Every claim carries source ids; the validator then
 * checks those ids against what was actually retrieved.
 */

// Haiku 5.5 is the cheapest active Claude model on Forge LLM. Swap here to
// compare quality (e.g. 'claude-sonnet-5-5'). Note: the 5.x models reject
// temperature/top_p, so we send neither.
export const MODEL = 'claude-haiku-5-5';

const SECTIONS = ['explanation', 'whyItMatters', 'customerImpact', 'risks', 'progress'];

const claimList = (description) => ({
  type: 'array',
  description,
  items: {
    type: 'object',
    properties: {
      text: { type: 'string', description: 'One short sentence in everyday words: no jargon, acronyms or code names.' },
      kind: {
        type: 'string',
        enum: ['confirmed', 'inferred'],
        description:
          'confirmed = directly stated in the cited sources. inferred = your reasonable interpretation; say so.',
      },
      sources: {
        type: 'array',
        items: { type: 'string' },
        description: 'Source ids (e.g. J1, C2) that support this sentence.',
      },
    },
    required: ['text', 'kind', 'sources'],
  },
});

const TOOL = {
  type: 'function',
  function: {
    name: 'submit_translation',
    description: 'Submit the audience-specific translation of the Jira issue.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'A jargon-free title for the work.' },
        explanation: claimList('What is being changed, in plain language (2–4 sentences).'),
        whyItMatters: claimList('Why it is being changed and why it matters to the business.'),
        customerImpact: claimList('Who benefits or is affected, and how.'),
        risks: claimList('What could go wrong or is uncertain.'),
        progress: claimList('Current status in plain terms, including blockers and dates if known.'),
        glossary: {
          type: 'array',
          description: 'Unavoidable technical terms, explained in one line each.',
          items: {
            type: 'object',
            properties: { term: { type: 'string' }, meaning: { type: 'string' } },
            required: ['term', 'meaning'],
          },
        },
        missingContext: {
          type: 'array',
          items: { type: 'string' },
          description: 'Questions the sources do not answer that this audience would ask.',
        },
      },
      required: ['title', ...SECTIONS, 'missingContext'],
    },
  },
};

/**
 * Plain-language rules shared by the translation and correction prompts.
 * The reader has never seen the code, the ticket or the team's shorthand.
 */
const PLAIN_LANGUAGE = `Plain language (most important):
- Write for someone who has never seen code, Jira or this team's shorthand. If they would need to look a word up, do not use it.
- Never put engineering terms, acronyms, product or protocol names, flag or config names, endpoints, metric names or code identifiers in a sentence. Say what the thing does for people instead. Examples:
  "OAuth2 auth-code + PKCE" -> "a more secure way of signing in"
  "refresh-token rotation" -> "keeping people signed in safely"
  "behind the auth.pkce.enabled flag" -> "built, but switched off for now"
  "p95 login time under 2.5 s" -> "almost every sign-in should take under 2.5 seconds"
  "renew the IdP signing certificate and publish a new JWKS endpoint" -> "renew a security certificate the sign-in system relies on"
  "SEC-12 penetration test finding" -> "a security review found a high-risk weakness"
- Ticket and finding keys (like POP-6 or SEC-12) only right after a plain description of what they are, never on their own, and never in the title.
- Jira statuses in everyday words: "To Do" -> "not started", "In Progress" -> "in progress", "Done" -> "finished". No team slang like "go/no-go", "scope item", "unblocked" or "rollout gate".
- Keep every number, date and name of a person or team; explain units in everyday words.
- Plain wording must keep the same meaning. Do not drop a fact that changes a decision, and do not soften a risk.
- At most about 25 words per sentence. One idea per sentence.
- The glossary is only for terms the reader will actually hear in meetings; keep it to 3 or fewer, each explained in everyday words.
- Before submitting, reread every sentence as the reader and rewrite any word they would not use themselves.`;

function systemPrompt(audienceKey) {
  const a = AUDIENCES[audienceKey];
  return `You are explain2. You translate technical Jira work for a non-technical reader without losing technical accuracy.

Reader: ${a.label}. ${a.guidance}

Length: ${a.length} Put the most important sentence first in every section; extra sentences are cut from the end. Shorter never means dropping a date, a blocker or a risk that changes a decision; cut background first.

Rules:
- Use only the SOURCES provided. Cite source ids on every sentence.
- Mark a sentence "confirmed" only if a cited source states it. Otherwise mark it "inferred".
- Never invent business benefits, customer numbers, dates or commitments. If the sources do not say why the work matters, say that it is not documented and add it to missingContext.
- Never include secrets, credentials, personal data or internal hostnames.
- Write dates the way people say them ("4 January 2027"), never as 2027-01-04.
- Respond only by calling submit_translation.

${PLAIN_LANGUAGE}`;
}

function userPrompt(sources, gaps) {
  const blocks = sources
    .map((s) => `[${s.id}] ${s.kind.toUpperCase()} — ${s.title}\n${s.text}`)
    .join('\n\n---\n\n');
  const gapText = gaps.length ? `\n\nKNOWN GAPS:\n- ${gaps.join('\n- ')}` : '';
  return `SOURCES:\n\n${blocks}${gapText}`;
}

/** Pulls the tool-call arguments out of the response, whatever shape they come in. */
export function extractArguments(response) {
  const message = response?.choices?.[0]?.message;
  const call = message?.tool_calls?.[0];
  const args = call?.function?.arguments ?? call?.arguments;
  if (args) return typeof args === 'string' ? JSON.parse(args) : args;
  // Fallback: some models answer in text; try to parse JSON from it.
  const content = typeof message?.content === 'string' ? message.content : '';
  const match = content.match(/\{[\s\S]*\}/);
  if (match) return JSON.parse(match[0]);
  throw new Error('The model did not return a structured translation.');
}

/**
 * Layer 4 — grounding check.
 * - Removes citations to sources that were never retrieved.
 * - A "confirmed" claim with no valid citation is downgraded to "inferred".
 * Returns the cleaned translation and counts for transparency.
 */
/**
 * The model occasionally sends a list as a JSON-encoded string, a single object
 * or a bare sentence instead of an array. Coerce all of those to an array.
 */
export function asList(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    const s = value.trim().replace(/<\/\w+>\s*$/, '').trim();
    if (!s) return [];
    if (s.startsWith('[') || s.startsWith('{')) {
      try {
        return asList(JSON.parse(s));
      } catch {
        /* fall through: treat as plain text */
      }
    }
    return [s];
  }
  if (value && typeof value === 'object') return [value];
  return [];
}

/** A question or note the model may send as a string or as {question: "..."} etc. */
export function asText(q) {
  if (typeof q === 'string') return q.trim();
  if (q && typeof q === 'object') {
    return String(q.question ?? q.text ?? q.q ?? Object.values(q).find((v) => typeof v === 'string') ?? '').trim();
  }
  return q == null ? '' : String(q);
}

/**
 * Sometimes the model leaks its raw tool-call syntax into one argument:
 * customerImpact = '[...]</customerImpact>\n<parameter name="risks">[...]'.
 * Split such strings back into the fields they name (without overwriting a
 * field the model did fill properly).
 */
const PARAM = /<\/?\w+>\s*<parameter name="(\w+)">/g;
export function salvageLeakedParams(translation) {
  for (const [key, value] of Object.entries({ ...translation })) {
    if (typeof value !== 'string' || !value.includes('<parameter name=')) continue;
    const parts = value.split(PARAM); // [own, name1, chunk1, name2, chunk2, ...]
    translation[key] = parts[0];
    for (let i = 1; i < parts.length; i += 2) {
      const name = parts[i];
      const existing = translation[name];
      const empty = existing == null || (Array.isArray(existing) && existing.length === 0) || existing === '';
      if (empty) translation[name] = parts[i + 1];
    }
  }
  return translation;
}

/**
 * Holds each section to the reader's length. Sentences are kept in the
 * model's order (most important first); risks always keep at least two, so a
 * short version never hides a second risk.
 */
export function capLength(translation, limits) {
  if (!limits) return translation;
  for (const section of SECTIONS) {
    const list = asList(translation[section]);
    let max = limits[section] ?? (section === 'explanation' ? limits.explanation : limits.section);
    if (section === 'risks') max = Math.max(max, 2);
    translation[section] = list.slice(0, max);
  }
  return translation;
}

export function ground(translation, sources, limits) {
  salvageLeakedParams(translation);
  capLength(translation, limits);
  const valid = new Set(sources.map((s) => s.id));
  const stats = { claims: 0, confirmed: 0, inferred: 0, downgraded: 0, droppedCitations: 0 };

  for (const section of SECTIONS) {
    translation[section] = asList(translation[section]).map((raw) => {
      const claim = typeof raw === 'string' ? { text: raw, kind: 'inferred', sources: [] } : raw;
      const cited = asList(claim.sources).filter((id) => valid.has(id));
      stats.droppedCitations += asList(claim.sources).length - cited.length;
      let kind = claim.kind === 'confirmed' ? 'confirmed' : 'inferred';
      if (kind === 'confirmed' && cited.length === 0) {
        kind = 'inferred';
        stats.downgraded += 1;
      }
      stats.claims += 1;
      stats[kind] += 1;
      return { text: humanDates(String(claim.text ?? '')), kind, sources: cited };
    });
  }
  // Titles are for people, not trackers: drop a trailing "(POP-2)" the model sometimes adds.
  translation.title = humanDates(String(translation.title ?? '')).replace(/\s*[(\[][A-Z][A-Z0-9]+-\d+[)\]]\s*$/, '').trim();
  translation.glossary = asList(translation.glossary).filter((g) => g && typeof g === 'object');
  translation.missingContext = asList(translation.missingContext).map(asText).filter(Boolean).map(humanDates);
  return { translation, stats };
}

/**
 * Step 1 (runs as the user): gather the citable context.
 * Kept separate so the slow model call can run in an async consumer while
 * retrieval still happens with the requesting user's permissions.
 */
export async function prepareTranslation(issueKey, audienceInput, accountId) {
  const audience = normaliseAudience(audienceInput);
  const t0 = Date.now();
  const { issue, sources, gaps } = await buildContext(issueKey, accountId); // raw issue left out: keeps the queue payload small
  console.log(`context ${issueKey}: ${sources.length} sources, ${gaps.length} gaps, ${Date.now() - t0}ms`);
  return { audience, issue, sources, gaps };
}

/** End-to-end, in one call (used by the Rovo action). */
export async function translateIssue(issueKey, audienceInput, accountId) {
  return runTranslation(await prepareTranslation(issueKey, audienceInput, accountId));
}

/** Step 2 (no product API calls): call the model, ground, and shape the result. */
export async function runTranslation({ audience, issue, sources, gaps }) {
  const started = Date.now();
  const response = await llmChat({
    model: MODEL,
    max_completion_tokens: 2000,
    messages: [
      { role: 'system', content: systemPrompt(audience) },
      { role: 'user', content: userPrompt(sources, gaps) },
    ],
    tools: [TOOL],
    tool_choice: { type: 'function', function: { name: 'submit_translation' } },
  });

  console.log(`llm ${issue.key}: ${Date.now() - started}ms, usage ${JSON.stringify(response?.usage || {})}`);
  const { translation, stats } = ground(extractArguments(response), sources, AUDIENCES[audience]?.limits);
  // Merge retrieval gaps the model may have missed.
  for (const g of gaps) {
    if (!translation.missingContext.includes(g)) translation.missingContext.push(g);
  }

  const cited = new Set(SECTIONS.flatMap((s) => translation[s].flatMap((c) => c.sources)));

  return {
    issueKey: issue.key,
    audience,
    audienceLabel: AUDIENCES[audience].label,
    original: { title: issue.title, description: issue.description, facts: issue.facts },
    translation,
    stats,
    // Every source we read, flagged by whether the translation actually relies on it.
    sources: sources.map(({ id, kind, title, url }) => ({ id, kind, title, url, cited: cited.has(id) })),
    meta: { model: MODEL, ms: Date.now() - started, usage: response?.usage || null },
  };
}

/* ── Correction drafting ──────────────────────────────────────────────────── */

const CORRECTION_TOOL = {
  type: 'function',
  function: {
    name: 'submit_correction',
    description: 'Submit a short correction to a stakeholder update that is no longer accurate.',
    parameters: {
      type: 'object',
      properties: {
        headline: { type: 'string', description: 'One line saying what changed, in plain language.' },
        message: {
          type: 'string',
          description: 'A short, calm correction (2–4 sentences) the author can post. Plain language for the audience.',
        },
        askOwner: {
          type: 'array',
          items: { type: 'string' },
          description: 'Questions to confirm with the engineering owner before posting, if the facts leave something open.',
        },
      },
      required: ['headline', 'message', 'askOwner'],
    },
  },
};

/**
 * Drafts a correction for a published statement that has drifted.
 * Inputs are only facts: what was said, what changed (from Jira), and the
 * current issue facts. The model must not invent new dates or reasons.
 */
export async function draftCorrection({ statement, drift, current }) {
  const a = AUDIENCES[normaliseAudience(statement.audience)];
  const said = [
    `Title: ${statement.translation?.title}`,
    ...['explanation', 'progress'].flatMap((s) => (statement.translation?.[s] || []).map((c) => `- ${c.text}`)),
  ].join('\n');
  const changes = humanDates(drift.map((d) => `- ${d.label}: ${d.was} → ${d.now}. ${d.note}`).join('\n'));

  const response = await llmChat({
    model: MODEL,
    max_completion_tokens: 800,
    messages: [
      {
        role: 'system',
        content: `You are explain2. A stakeholder update about Jira work is no longer accurate. Write a correction for the same reader: ${a.label}. ${a.guidance}
Rules: use only the facts given. Do not invent reasons, new dates or promises. If the reason for a change is not given, say it is being confirmed and add a question for the owner. Be calm and brief. Write dates the way people say them, e.g. "21 December 2026", never as 2026-12-21. Questions for the owner may use the team's terms; the message itself may not. Respond only by calling submit_correction.

${PLAIN_LANGUAGE}`,
      },
      {
        role: 'user',
        content: humanDates(
          `Issue: ${statement.issueKey}\n\nWHAT WAS SAID on ${statement.createdAt.slice(0, 10)}:\n${said}\n\nWHAT CHANGED IN JIRA SINCE:\n${changes}\n\nCURRENT FACTS:\n${JSON.stringify(current)}`
        ),
      },
    ],
    tools: [CORRECTION_TOOL],
    tool_choice: { type: 'function', function: { name: 'submit_correction' } },
  });
  const out = extractArguments(response);
  return {
    headline: humanDates(out.headline) || 'This update has changed',
    message: humanDates(out.message) || '',
    askOwner: asList(out.askOwner).map(asText).filter(Boolean).map(humanDates),
  };
}
