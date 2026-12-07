import api, { route } from '@forge/api';
import { humanDates } from './dates';

/**
 * Publishing: turns a translation or a correction into a Jira comment (ADF).
 * Posted as the app only after the person confirmed in the UI and passed an
 * explicit ADD_COMMENTS check; the comment opens by @mentioning them, so it is
 * clear who chose to publish it. explain2 never posts on its own.
 */

const SECTION_TITLES = {
  explanation: 'In plain English',
  whyItMatters: 'Why it matters',
  customerImpact: 'Who is affected',
  risks: 'Risks and unknowns',
  progress: 'Where it stands',
};

// ADF rejects empty text nodes, so every helper guards against them.
const text = (t, marks) => (t ? [{ type: 'text', text: String(t), ...(marks ? { marks } : {}) }] : []);
const para = (...parts) => ({ type: 'paragraph', content: parts.flat().filter(Boolean) });
const heading = (t, level = 3) => ({ type: 'heading', attrs: { level }, content: text(t) });
const bullets = (items) => ({
  type: 'bulletList',
  content: items.map((i) => ({ type: 'listItem', content: [para(i)] })),
});
const link = (label, href) => text(label, [{ type: 'link', attrs: { href } }]);
const em = (t) => text(t, [{ type: 'em' }]);

const mention = (accountId) => ({ type: 'mention', attrs: { id: accountId } });

export function translationToAdf(result, accountId) {
  const t = result.translation;
  const byId = Object.fromEntries(result.sources.map((s) => [s.id, s]));
  const content = [
    heading(`🪄 ${t.title}`),
    para(mention(accountId), ...em(` shared this plain-language update for a ${result.audienceLabel.toLowerCase()}, written with explain2.`)),
  ];

  for (const [key, title] of Object.entries(SECTION_TITLES)) {
    if (!t[key]?.length) continue;
    content.push(heading(title, 4));
    content.push(
      bullets(
        t[key].map((c) => [
          ...text(c.text),
          ...(c.kind === 'inferred' ? em(' (inferred)') : []),
          ...text(c.sources.length ? ` [${c.sources.join(', ')}]` : ''),
        ])
      )
    );
  }

  const cited = result.sources.filter((s) => s.cited);
  if (cited.length) {
    content.push(heading('Sources', 4));
    content.push(bullets(cited.map((s) => [...text(`[${s.id}] `), ...link(byId[s.id].title, byId[s.id].url)])));
  }
  content.push(para(em('Sentences marked (inferred) are interpretation, not stated in the sources. explain2 will flag this update if the facts behind it change.')));
  return { type: 'doc', version: 1, content };
}

export function correctionToAdf({ headline, message, drift, original, accountId }) {
  return {
    type: 'doc',
    version: 1,
    content: [
      heading(`🔁 Update: ${headline}`),
      para(mention(accountId), ...em(' posted this correction with explain2.')),
      para(text(message)),
      heading('What changed since the last update', 4),
      bullets(drift.map((d) => text(humanDates(`${d.label}: ${d.was} → ${d.now}`)))),
      para(em(humanDates(`Corrects the update "${original}" — flagged by explain2 when the facts behind it changed.`))),
    ],
  };
}

export async function postComment(issueKey, adf) {
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: adf }),
  });
  if (!res.ok) throw new Error(`Could not post the comment (HTTP ${res.status}): ${(await res.text()).slice(0, 200)}`);
  return res.json();
}
