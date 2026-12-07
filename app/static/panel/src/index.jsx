import React, { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { invoke, router, view } from '@forge/bridge';
import { humanDates } from '../../../src/lib/dates';

/*
 * The explain2 issue panel. Written for the person who has to understand the
 * ticket, not the person who wrote it: pick who you are explaining to, read it
 * like a short note, see where each sentence comes from, and share it.
 */

const READER = {
  executive: 'an executive',
  'product-manager': 'a product manager',
  'business-stakeholder': 'a business stakeholder',
  'customer-support': 'the support team',
  'project-manager': 'a project manager',
};
const readerOf = (a) => READER[a?.audience || a?.value] || `a ${String(a?.audienceLabel || a?.label || 'reader').toLowerCase()}`;

const SECTIONS = [
  ['whyItMatters', 'Why it matters'],
  ['customerImpact', 'Who it affects'],
  ['progress', 'Where it stands'],
  ['risks', 'What could go wrong'],
];

const WORKING_STEPS = (reader) => [
  'Reading the ticket',
  'Following its Epic and linked work',
  'Reading the related Confluence pages',
  `Writing it for ${reader}`,
  'Checking every sentence against the sources',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Polls a background job until it finishes (up to ~3 minutes). */
async function waitForJob(jobId) {
  for (let i = 0; i < 90; i++) {
    await sleep(2000);
    const job = await invoke('getJob', { jobId });
    if (job.status === 'done') return job.result;
    if (job.status === 'error' || job.status === 'missing') throw new Error(job.error || 'The job was lost. Try again.');
  }
  throw new Error('This took too long. Try again.');
}

/** A date as people say it. Timestamps use the reader's own day, not UTC's. */
const fmtDate = (iso) => {
  if (!iso) return '';
  const s = String(iso);
  if (s.length <= 10) return humanDates(s);
  const d = new Date(s);
  const local = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return humanDates(local);
};
const fmtValue = (v) => {
  if (v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length)) return 'none';
  return humanDates(Array.isArray(v) ? v.join(', ') : String(v));
};
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const openLink = (url) => (e) => {
  e.preventDefault();
  router.open(url);
};

/* ── Small pieces ─────────────────────────────────────────────────────────── */

const Pill = ({ tone, children }) => <span className={`pill pill--${tone}`}>{children}</span>;

function Working({ steps, at }) {
  return (
    <ol className="working" aria-live="polite">
      {steps.map((s, i) => (
        <li key={s} className={i < at ? 'done' : i === at ? 'now' : 'todo'}>
          <span className="working__mark" aria-hidden="true" />
          {s}
        </li>
      ))}
    </ol>
  );
}

/** One sentence. Inferred sentences are styled differently; source numbers follow. */
function Sentence({ claim, numberOf, sourceById }) {
  const nums = (claim.sources || []).map((id) => [id, numberOf[id]]).filter(([, n]) => n);
  const inferred = claim.kind !== 'confirmed';
  return (
    <span className={inferred ? 'sentence sentence--inferred' : 'sentence'} title={inferred ? 'Our reading: not stated in the sources' : undefined}>
      {claim.text}
      {nums.map(([id, n]) => (
        <a key={id} className="cite" href={sourceById[id]?.url} onClick={openLink(sourceById[id]?.url)} title={sourceById[id]?.title}>
          {n}
        </a>
      ))}{' '}
    </span>
  );
}

const Prose = ({ claims, ...rest }) => (
  <p className="prose">
    {claims.map((c, i) => (
      <Sentence key={i} claim={c} {...rest} />
    ))}
  </p>
);

/* ── An update someone shared that the facts no longer support ────────────── */

function StaleUpdate({ statement, onCorrected }) {
  const wrong = statement.health === 'wrong';
  const [stage, setStage] = useState('idle'); // idle | drafting | draft | confirm | posting
  const [draft, setDraft] = useState(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState(null);

  const startDraft = async () => {
    setStage('drafting');
    setError(null);
    try {
      const started = await invoke('draftCorrection', { statementId: statement.id });
      if (started.error) throw new Error(started.error);
      const result = await waitForJob(started.jobId);
      setDraft({ jobId: started.jobId, ...result });
      setMessage(result.message);
      setStage('draft');
    } catch (e) {
      setError(e.message);
      setStage('idle');
    }
  };

  const post = async () => {
    setStage('posting');
    setError(null);
    try {
      const res = await invoke('publishCorrection', { statementId: statement.id, jobId: draft.jobId, message });
      if (res.error) throw new Error(res.error);
      onCorrected();
    } catch (e) {
      setError(e.message);
      setStage('draft');
    }
  };

  return (
    <article className={`alert alert--${wrong ? 'bad' : 'warn'}`}>
      <div className="alert__top">
        <Pill tone={wrong ? 'bad' : 'warn'}>{wrong ? 'No longer true' : 'Out of date'}</Pill>
        <span className="muted">Shared with {readerOf(statement)} on {fmtDate(statement.createdAt)}</span>
      </div>
      <p className="alert__quote">“{humanDates(statement.title)}”</p>

      <div className="changed">
        <span className="label">What changed since</span>
        <ul>
          {(statement.drift || []).map((d, i) => (
            <li key={i}>
              <strong>{d.label}:</strong> <span className="was">{fmtValue(d.was)}</span> <span className="arrow">→</span>{' '}
              <span className="now">{fmtValue(d.now)}</span>
              {d.note ? <span className="note"> {d.note}</span> : null}
            </li>
          ))}
        </ul>
      </div>

      {(stage === 'idle' || stage === 'drafting') && (
        <div className="row">
          <button className={`btn ${wrong ? 'btn--danger' : 'btn--primary'}`} onClick={startDraft} disabled={stage === 'drafting'}>
            {stage === 'drafting' ? 'Writing a correction…' : 'Write a correction'}
          </button>
          <span className="muted">You'll see it before anything is posted.</span>
        </div>
      )}

      {draft && stage !== 'idle' && stage !== 'drafting' && (
        <div className="draft">
          <span className="label">Correction</span>
          <p className="draft__headline">{draft.headline}</p>
          <textarea value={message} onChange={(e) => setMessage(e.target.value)} rows={5} aria-label="Correction message" />
          {draft.askOwner?.length > 0 && (
            <div className="ask">
              <span className="label">Check with the engineering owner first</span>
              <ul>
                {draft.askOwner.map((q, i) => (
                  <li key={i}>{q}</li>
                ))}
              </ul>
            </div>
          )}
          {stage === 'draft' ? (
            <div className="row">
              <button className="btn btn--primary" onClick={() => setStage('confirm')} disabled={!message.trim()}>
                Post correction…
              </button>
              <button className="btn btn--subtle" onClick={() => { setDraft(null); setStage('idle'); }}>
                Discard
              </button>
            </div>
          ) : (
            <div className="confirm">
              <p>
                This adds the correction as a comment from you on this ticket. Everyone who can see the ticket can read it, and the original update
                is marked as corrected.
              </p>
              <div className="row">
                <button className="btn btn--primary" onClick={post} disabled={stage === 'posting'}>
                  {stage === 'posting' ? 'Posting…' : 'Post it'}
                </button>
                <button className="btn btn--subtle" onClick={() => setStage('draft')} disabled={stage === 'posting'}>
                  Not yet
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {error && <p className="error">{error}</p>}
    </article>
  );
}

/* ── The explanation itself ───────────────────────────────────────────────── */

const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** A section folded to its heading; the reader opens what they need. */
function Fold({ title, note, open, className = '', children }) {
  return (
    <details className={`block fold ${className}`} open={open}>
      <summary>
        <h3>{title}</h3>
        {note && <span className="fold__note">{note}</span>}
      </summary>
      <div className="fold__body">{children}</div>
    </details>
  );
}

function Explanation({ result, onShare, shareState, shareError }) {
  const t = result.translation;
  const [showOriginal, setShowOriginal] = useState(false);
  const [allOpen, setAllOpen] = useState(false);

  const cited = result.sources.filter((s) => s.cited);
  const uncited = result.sources.filter((s) => !s.cited);
  const numberOf = useMemo(() => Object.fromEntries(cited.map((s, i) => [s.id, i + 1])), [result]);
  const sourceById = useMemo(() => Object.fromEntries(result.sources.map((s) => [s.id, s])), [result]);
  const sentenceProps = { numberOf, sourceById };

  const facts = result.original?.facts || {};
  const { confirmed = 0, inferred = 0 } = result.stats || {};
  const total = confirmed + inferred;

  return (
    <section className="result">
      <span className="eyebrow">For {readerOf(result)}</span>
      <h2 className="result__title">{t.title}</h2>

      <div className="facts">
        {facts.status && <span className="fact"><span className="fact__k">Status</span> {facts.status}</span>}
        <span className="fact"><span className="fact__k">Due</span> {facts.dueDate ? fmtDate(facts.dueDate) : 'no date set'}</span>
        {facts.fixVersions?.length > 0 && <span className="fact"><span className="fact__k">Release</span> {facts.fixVersions.join(', ')}</span>}
      </div>

      {t.explanation?.length > 0 && <Prose claims={t.explanation} {...sentenceProps} />}

      {total > 0 && (
        <div className="trust">
          <div className="trust__bar" aria-hidden="true">
            <span className="trust__solid" style={{ width: `${(confirmed / total) * 100}%` }} />
          </div>
          <p>
            <strong>{confirmed} of {total}</strong> sentences come straight from the ticket and its pages.{' '}
            {inferred > 0 && (
              <>
                The other {inferred} are <span className="sentence--inferred">our reading</span>, so double-check them.
              </>
            )}
          </p>
        </div>
      )}

      <button className="link-btn fold-all" onClick={() => setAllOpen(!allOpen)}>
        {allOpen ? 'Fold all sections' : 'Open all sections'}
      </button>

      {SECTIONS.map(([key, title]) =>
        t[key]?.length ? (
          <Fold key={`${key}${allOpen}`} title={title} note={count(t[key].length, 'sentence', 'sentences')} open={allOpen}>
            <Prose claims={t[key]} {...sentenceProps} />
          </Fold>
        ) : null
      )}

      {t.missingContext?.length > 0 && (
        <Fold
          key={`ask${allOpen}`}
          className="block--ask"
          title="Not written down anywhere yet"
          note={`${count(t.missingContext.length, 'question', 'questions')} to ask before you share this`}
          open={allOpen}
        >
          <ul>
            {t.missingContext.map((m, i) => (
              <li key={i}>{m}</li>
            ))}
          </ul>
        </Fold>
      )}

      {t.glossary?.length > 0 && (
        <Fold key={`words${allOpen}`} title="Words you might hear" note={count(t.glossary.length, 'word', 'words')} open={allOpen}>
          <dl className="glossary">
            {t.glossary.map((g, i) => (
              <div key={i}>
                <dt>{g.term}</dt>
                <dd>{g.meaning}</dd>
              </div>
            ))}
          </dl>
        </Fold>
      )}

      <div className="block sources">
        <h3>Where this comes from</h3>
        <ol>
          {cited.map((s) => (
            <li key={s.id}>
              <span className="src-kind">{s.kind === 'confluence' ? 'Page' : 'Ticket'}</span>
              <a href={s.url} onClick={openLink(s.url)}>{s.title}</a>
            </li>
          ))}
        </ol>
        {uncited.length > 0 && <p className="muted small">Also read, not relied on: {uncited.map((s) => s.title).join('; ')}</p>}
      </div>

      <button className="link-btn" onClick={() => setShowOriginal(!showOriginal)} aria-expanded={showOriginal}>
        {showOriginal ? 'Hide the original ticket wording' : 'Show the original ticket wording'}
      </button>
      {showOriginal && (
        <div className="original">
          <strong>{result.original.title}</strong>
          <p>{result.original.description || '(no description)'}</p>
        </div>
      )}

      <Share result={result} onShare={onShare} state={shareState} error={shareError} />
    </section>
  );
}

function Share({ result, onShare, state, error }) {
  const [confirming, setConfirming] = useState(false);
  const facts = result.original?.facts || {};

  if (state === 'done') {
    return (
      <div className="shared">
        <strong>Shared, and being watched.</strong> It's a comment on this ticket now. If the due date, release, blockers or status change, explain2
        will flag it here and on the explain2 page.
      </div>
    );
  }

  return (
    <div className="share">
      {!confirming ? (
        <div className="row">
          <button className="btn btn--primary" onClick={() => setConfirming(true)}>
            Share as a comment…
          </button>
          <span className="muted">Nothing is posted until you confirm.</span>
        </div>
      ) : (
        <div className="confirm">
          <p>
            This posts the update as a comment from you. Everyone who can see this ticket can read it; the ticket itself is not changed.
          </p>
          <p className="muted">
            explain2 will keep an eye on what it relies on (status <strong>{facts.status || 'none'}</strong>, due{' '}
            <strong>{facts.dueDate ? fmtDate(facts.dueDate) : 'none'}</strong>, release <strong>{facts.fixVersions?.join(', ') || 'none'}</strong>{' '}
            and blockers) and tell you if it stops being true.
          </p>
          <div className="row">
            <button className="btn btn--primary" onClick={() => onShare().then((ok) => ok && setConfirming(false))} disabled={state === 'posting'}>
              {state === 'posting' ? 'Posting…' : 'Post it'}
            </button>
            <button className="btn btn--subtle" onClick={() => setConfirming(false)} disabled={state === 'posting'}>
              Not yet
            </button>
          </div>
        </div>
      )}
      {error && <p className="error">{error}</p>}
    </div>
  );
}

/* ── The panel ───────────────────────────────────────────────────────────── */

/** The explain2 page in Jira's Apps menu (global page), from this module's context. */
async function explain2PagePath() {
  const ctx = await view.getContext();
  const appId = String(ctx?.localId || '').match(/extension\/([0-9a-f-]{36})\//)?.[1];
  return appId && ctx?.environmentId ? `/jira/apps/${appId}/${ctx.environmentId}` : null;
}

/** Watched Confluence pages that say something about this ticket that Jira no longer supports. */
function Mentions() {
  const [mentions, setMentions] = useState([]);
  useEffect(() => {
    invoke('getMentions').then((m) => setMentions(Array.isArray(m) ? m : [])).catch(() => {});
  }, []);
  const bad = mentions.flatMap((m) => m.claims.filter((c) => c.check?.state === 'mismatch').map((c) => ({ ...c, page: m })));
  if (!mentions.length) return null;
  if (!bad.length) {
    return (
      <p className="ok">
        <span className="ok__dot" aria-hidden="true" />
        {mentions.length === 1 ? `“${mentions[0].title}” still matches this ticket.` : `${mentions.length} watched pages still match this ticket.`}
      </p>
    );
  }
  const open = async () => {
    const path = await explain2PagePath();
    if (path) router.navigate(path);
  };
  return (
    <section className="alert alert--bad mention">
      <div className="alert__top">
        <strong>{bad.length === 1 ? 'A page no longer matches this ticket' : `${bad.length} statements on pages no longer match this ticket`}</strong>
      </div>
      {bad.map((c) => (
        <p key={`${c.page.pageId}-${c.id}`} className="small">
          <a href={c.page.url} onClick={(e) => { e.preventDefault(); router.open(c.page.url); }}>
            {c.page.title}
          </a>{' '}
          says “{String(c.quote || '').replace(/^[\s|]+|[\s|]+$/g, '').replace(/\s*\|\s*/g, ' · ')}” Jira records <strong>{c.check.jira}</strong>.
        </p>
      ))}
      <p className="small muted">Not sure which is right? Explain this ticket below first, then decide.</p>
      <button className="link-btn" onClick={open}>
        Decide which is right on the explain2 page
      </button>
    </section>
  );
}

function App() {
  const [audiences, setAudiences] = useState([]);
  const [audience, setAudience] = useState('product-manager');
  const [statements, setStatements] = useState(null);
  const [working, setWorking] = useState(false);
  const [step, setStep] = useState(0);
  const [job, setJob] = useState(null); // { jobId, result } | { error }
  const [shareState, setShareState] = useState(null); // posting | done
  const [shareError, setShareError] = useState(null);

  const loadStatements = () =>
    invoke('getStatements')
      .then(setStatements)
      .catch(() => setStatements([]));

  useEffect(() => {
    view.theme?.enable?.().catch(() => {});
    invoke('getAudiences').then(setAudiences).catch(() => {});
    loadStatements();
  }, []);

  // The work happens in one background job; the steps are paced to roughly match it.
  useEffect(() => {
    if (!working) return undefined;
    setStep(0);
    const timer = setInterval(() => setStep((s) => Math.min(s + 1, 4)), 5000);
    return () => clearInterval(timer);
  }, [working]);

  const chosen = audiences.find((a) => a.value === audience) || { value: audience };
  const reader = readerOf(chosen);

  const explain = async () => {
    setWorking(true);
    setJob(null);
    setShareState(null);
    setShareError(null);
    try {
      const started = await invoke('translate', { audience });
      if (started?.error) throw new Error(started.error);
      setJob({ jobId: started.jobId, result: await waitForJob(started.jobId) });
    } catch (e) {
      setJob({ error: e.message || String(e) });
    } finally {
      setWorking(false);
    }
  };

  const share = async () => {
    setShareState('posting');
    setShareError(null);
    try {
      const res = await invoke('publish', { jobId: job.jobId });
      if (res.error) throw new Error(res.error);
      setShareState('done');
      loadStatements();
      return true;
    } catch (e) {
      setShareError(e.message);
      setShareState(null);
      return false;
    }
  };

  const active = (statements || []).filter((s) => s.status !== 'corrected');
  const stale = active.filter((s) => s.health && s.health !== 'fresh');
  const fresh = active.filter((s) => !s.health || s.health === 'fresh');
  const result = job?.result;
  const sameReader = result && result.audience === audience;

  return (
    <main className="panel">
      <Mentions />
      {stale.map((s) => (
        <StaleUpdate key={s.id} statement={s} onCorrected={loadStatements} />
      ))}
      {fresh.length > 0 && !stale.length && (
        <p className="ok">
          <span className="ok__dot" aria-hidden="true" />
          {fresh.length === 1
            ? `The update shared on ${fmtDate(fresh[0].createdAt)} still matches the ticket.`
            : `All ${plural(fresh.length, 'update')} shared about this ticket still match it.`}
        </p>
      )}

      <section className="ask-box">
        <div className="ask-box__label" id="reader-label">Explain this ticket to</div>
        <div className="chips" role="radiogroup" aria-labelledby="reader-label">
          {(audiences.length ? audiences : [{ value: 'product-manager' }]).map((a) => (
            <button
              key={a.value}
              role="radio"
              aria-checked={a.value === audience}
              className={a.value === audience ? 'chip chip--on' : 'chip'}
              onClick={() => setAudience(a.value)}
              disabled={working}
            >
              {readerOf(a)}
            </button>
          ))}
        </div>
        {!working && (!result || !sameReader) && (
          <button className="btn btn--primary btn--big" onClick={explain}>
            Explain it to {reader}
          </button>
        )}
        {!working && result && sameReader && (
          <button className="link-btn" onClick={explain}>
            Write it again
          </button>
        )}
        {!result && !working && !job?.error && (
          <p className="muted small">
            Reads this ticket, its Epic, linked work and related Confluence pages, then writes a short note for the reader you picked, with every
            sentence linked to where it came from. Use it to understand what Jira records, or share it: explain2 then checks it against Jira like
            any page.
          </p>
        )}
      </section>

      {working && <Working steps={WORKING_STEPS(reader)} at={step} />}

      {job?.error && (
        <div className="alert alert--bad">
          <strong>That didn't work.</strong>
          <p className="muted small">{job.error}</p>
          <button className="btn btn--subtle" onClick={explain}>
            Try again
          </button>
        </div>
      )}

      {result && !working && <Explanation result={result} onShare={share} shareState={shareState} shareError={shareError} />}
    </main>
  );
}

createRoot(document.getElementById('root')).render(<App />);
