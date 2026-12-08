import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { invoke, router, view } from '@forge/bridge';
import { humanDates } from '../../../src/lib/dates';
import { correctionText, readableQuote as tidyQuote } from '../../../src/lib/claims';

/*
 * The explain2 ledger, written for the people who read updates rather than the
 * people who write tickets: what we told people, and whether it is still true.
 * Only updates about issues the viewer can see are returned by the resolver.
 */

const HEALTH = {
  wrong: { label: 'No longer true', tone: 'bad' },
  outdated: { label: 'Out of date', tone: 'warn' },
  fresh: { label: 'Still true', tone: 'good' },
  corrected: { label: 'Corrected', tone: 'quiet' },
};

const sampleSteps = (pageName) => [
  { step: 'project', label: 'Creating the Jira project and releases' },
  { step: 'issues', label: 'Writing the Epic, stories, bug and task' },
  { step: 'workflow', label: 'Moving work along and adding comments' },
  { step: 'confluence', label: 'Writing the Confluence background pages' },
  { step: 'status', label: `Writing the ${pageName} for explain2 to watch` },
];
const RESET_STEP = { step: 'reset', label: 'Putting the sample tickets back and clearing earlier updates' };
const RESET_NOTE =
  "Puts the sample tickets' dates, releases and statuses back, removes explain2's own comments on the sample tickets, rewrites the status page, and clears their updates and watched pages here. Comments people wrote stay.";

const READER = {
  executive: 'an executive',
  'product-manager': 'a product manager',
  'business-stakeholder': 'a business stakeholder',
  'customer-support': 'the support team',
  'project-manager': 'a project manager',
};
const readerOf = (s) => READER[s.audience] || String(s.audienceLabel || 'a reader').toLowerCase();

const healthOf = (s) => (s.status === 'corrected' ? 'corrected' : s.health || 'fresh');

// Dates the way people say them ("4 January 2027"), matching the issue panel.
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
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(v))) return fmtDate(String(v));
  return String(v);
};

/* ── Small pieces ─────────────────────────────────────────────────────────── */

const Pill = ({ tone, children }) => <span className={`pill pill--${tone}`}>{children}</span>;

const IssueLink = ({ siteUrl, issueKey }) => (
  <a
    className="issue-link"
    href={`${siteUrl}/browse/${issueKey}`}
    onClick={(e) => {
      e.preventDefault();
      router.navigate(`/browse/${issueKey}`);
    }}
  >
    {issueKey}
  </a>
);

/* ── Headline: one sentence that says where things stand ──────────────────── */

function Headline({ counts, total }) {
  const attention = (counts.wrong || 0) + (counts.outdated || 0);
  let title;
  let sub;
  if (!total) {
    title = 'Nothing shared yet.';
    sub = 'When someone publishes a plain-language update from a Jira issue, it shows up here, and explain2 keeps checking it against Jira.';
  } else if (!attention) {
    title = 'Everything your team has told people is still true.';
    sub = `explain2 is watching ${counts.fresh || 0} ${counts.fresh === 1 ? 'update' : 'updates'} and will flag any that the facts in Jira stop supporting.`;
  } else {
    const wrong = counts.wrong || 0;
    const outdated = counts.outdated || 0;
    const parts = [];
    if (wrong) parts.push(`${wrong} ${wrong === 1 ? 'update is' : 'updates are'} no longer true`);
    if (outdated) parts.push(`${outdated} ${outdated === 1 ? 'is' : 'are'} out of date`);
    title = `${parts.join(', and ')}.`;
    title = title.charAt(0).toUpperCase() + title.slice(1);
    sub = 'Dates, releases or blockers changed after these were shared. Each one below says what changed, so whoever owns it can send a correction.';
  }
  return (
    <header className="headline">
      <h1>{title}</h1>
      <p>{sub}</p>
    </header>
  );
}

/* ── One shared update ────────────────────────────────────────────────────── */

function UpdateCard({ s, siteUrl, byId }) {
  const h = healthOf(s);
  const [open, setOpen] = useState(false);
  const said = (s.translation?.explanation || []).slice(0, 2);
  const correctedBy = s.correctedBy && byId[s.correctedBy];
  const corrects = s.corrects && byId[s.corrects];
  const drift = s.drift || [];

  return (
    <article className={`card card--${HEALTH[h].tone}`}>
      <div className="card__meta">
        <Pill tone={HEALTH[h].tone}>{HEALTH[h].label}</Pill>
        <span className="dot">·</span>
        <span>
          {s.kind === 'correction' ? 'Correction' : 'Update'} for {readerOf(s)}
        </span>
        <span className="dot">·</span>
        <span>{fmtDate(s.createdAt)}</span>
        <span className="card__issue">
          <IssueLink siteUrl={siteUrl} issueKey={s.issueKey} />
        </span>
      </div>

      <h2 className="card__title">{humanDates(s.title)}</h2>

      {s.kind === 'correction' && s.message ? (
        <p className="card__said">{humanDates(s.message)}</p>
      ) : (
        said.length > 0 && (
          <div className="card__said">
            <span className="label">What we said</span>
            {said.map((c, i) => (
              <p key={i}>
                {humanDates(c.text)}
                {c.kind === 'inferred' && <span className="inferred"> (our reading)</span>}
              </p>
            ))}
          </div>
        )
      )}

      {h !== 'corrected' && drift.length > 0 && (
        <div className={`changed changed--${HEALTH[h].tone}`}>
          <span className="label">What changed in Jira since</span>
          <ul>
            {drift.map((d, i) => (
              <li key={i}>
                {d.field === 'blockers' ? (
                  <span>{humanDates(d.note)}</span>
                ) : (
                  <>
                    <strong>{d.label}</strong>{' '}
                    <span className="was">{fmtValue(d.was)}</span> <span className="arrow">→</span>{' '}
                    <span className="now">{fmtValue(d.now)}</span>
                  </>
                )}
              </li>
            ))}
          </ul>
          {h === 'wrong' ? (
            <button className="btn btn--primary" onClick={() => router.navigate(`/browse/${s.issueKey}`)}>
              Open {s.issueKey} to send a correction
            </button>
          ) : (
            <button className="link-btn" onClick={() => router.navigate(`/browse/${s.issueKey}`)}>
              Still broadly right. Open {s.issueKey} if you want to send a quick follow-up
            </button>
          )}
        </div>
      )}

      {h === 'corrected' && (
        <p className="card__foot">
          Replaced on {fmtDate(s.correctedAt)}
          {correctedBy ? <> by “{humanDates(correctedBy.title)}”</> : null}.
        </p>
      )}
      {corrects && <p className="card__foot">Corrects “{humanDates(corrects.title)}”, shared {fmtDate(corrects.createdAt)}.</p>}

      {s.sources?.length > 0 && (
        <div className="card__sources">
          <button className="link-btn" onClick={() => setOpen(!open)} aria-expanded={open}>
            {open ? 'Hide sources' : `Based on ${s.sources.length} ${s.sources.length === 1 ? 'source' : 'sources'}`}
          </button>
          {open && (
            <ul>
              {s.sources.map((src) => (
                <li key={src.id}>
                  <span className="src-kind">{src.kind === 'confluence' ? 'Page' : 'Ticket'}</span>
                  <a href={src.url} onClick={(e) => { e.preventDefault(); router.open(src.url); }}>
                    {src.title}
                  </a>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </article>
  );
}

/* ── Sample project ───────────────────────────────────────────────────────── */

/**
 * The sample projects, folded into a small control in the page's corner so
 * the page itself is about the statements. Opens by itself only when no
 * sample has been loaded yet.
 */
function SampleCorner({ siteUrl, onLoaded }) {
  const [list, setList] = useState(null);
  const [open, setOpen] = useState(false);
  const [confluence, setConfluence] = useState(true);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const away = (e) => {
      if (ref.current && !ref.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);
  useEffect(() => {
    invoke('getSamples')
      .then((l) => {
        setList(l);
        if (!l.some((x) => x.state?.loadedAt)) setOpen(true);
      })
      .catch(() => setList([]));
    invoke('getSetup')
      .then((x) => setConfluence(x?.confluence !== false))
      .catch(() => {});
  }, []);
  if (!list?.length) return null;
  return (
    <details ref={ref} className="samples-corner" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Sample projects</summary>
      <div className="samples-pop">
        {!confluence && (
          <p className="samples-note">
            Confluence isn't connected to explain2 on this site yet. The samples need it for their pages: open the installation link again and add Confluence.
          </p>
        )}
        {list.map((sample) => (
          <SampleRow key={sample.id} sample={sample} siteUrl={siteUrl} onLoaded={onLoaded} />
        ))}
      </div>
    </details>
  );
}

function SampleRow({ sample, siteUrl, onLoaded }) {
  const SAMPLE_STEPS = sampleSteps(sample.pageName);
  const [state, setState] = useState(sample.state);
  const [running, setRunning] = useState(null);
  const [error, setError] = useState(null);
  const [confirming, setConfirming] = useState(false);
  const [steps, setSteps] = useState(SAMPLE_STEPS);

  const load = async (reset = false) => {
    const plan = reset ? [RESET_STEP, ...SAMPLE_STEPS] : SAMPLE_STEPS;
    setSteps(plan);
    setConfirming(false);
    setError(null);
    try {
      for (let i = 0; i < plan.length; i++) {
        setRunning(i);
        const res = await invoke('runSampleStep', { step: plan[i].step, sample: sample.id });
        if (!res?.ok) throw new Error(res?.error || 'Something went wrong.');
        if (res.jobId) await waitForJob(res.jobId); // explain2 reads the new status page
      }
      setState(await invoke('getSampleState', { sample: sample.id }));
      onLoaded?.();
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setRunning(null);
    }
  };

  const story = state?.issues?.[sample.lead];
  const loaded = Boolean(state?.loadedAt);

  return (
    <div className="sample-row">
      <div className="sample-row__head">
        <strong>{sample.name}</strong>
        {running === null && !confirming && (
          <button className="link-btn" onClick={() => (loaded ? setConfirming(true) : load(false))}>
            {loaded ? 'Reset' : 'Load'}
          </button>
        )}
      </div>
      {running !== null ? (
        <div className="progress" role="status">
          <div className="progress__bar" style={{ width: `${((running + 0.5) / steps.length) * 100}%` }} />
          <span>{steps[running].label}…</span>
        </div>
      ) : confirming ? (
        <div className="sample-row__confirm">
          <p>{RESET_NOTE}</p>
          <button className="btn btn--primary" onClick={() => load(true)}>Reset</button>{' '}
          <button className="link-btn" onClick={() => setConfirming(false)}>Cancel</button>
        </div>
      ) : loaded ? (
        <p>
          The {sample.pageName} disagrees with Jira about <IssueLink siteUrl={siteUrl} issueKey={story} />. Explain the ticket in its panel, then decide below.
        </p>
      ) : (
        <p>{sample.pitch} About half a minute; Jira admins only.</p>
      )}
      {error && <p className="error">{error}</p>}
    </div>
  );
}

/* ── Watched Confluence pages ─────────────────────────────────────────────── */

const FIELD = { dueDate: 'Due date', release: 'Release', status: 'Status', blocked: 'Blocked' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Polls a background job until it finishes. */
async function waitForJob(jobId) {
  for (let i = 0; i < 90; i++) {
    await sleep(i < 5 ? 1500 : 3000);
    const job = await invoke('getJob', { jobId });
    if (job?.status === 'done') return job.result;
    if (job?.status === 'error') throw new Error(job.error || 'Something went wrong.');
    if (job?.status === 'missing') throw new Error('The job was lost. Try again.');
  }
  throw new Error('This took too long. Try again.');
}

/**
 * What to change in the ticket by hand when Jira is the out-of-date side and
 * explain2 has no one-click fix (status and blockers are a person's call).
 */
function manualJiraStep(c) {
  const k = c.issueKey;
  if (c.field === 'status') {
    const to = { done: 'Done', 'in progress': 'In Progress', 'not started': 'To Do' }[c.value];
    if (to) return `In ${k}, move it to ${to}.`;
    if (c.value === 'on hold') return `In ${k}, put it on hold.`;
  }
  if (c.field === 'blocked') {
    if (c.value === 'not blocked') return `In ${k}, remove the "is blocked by" link, or finish the ticket that blocks it.`;
    return `In ${k}, add an "is blocked by" link to the ticket holding it up.`;
  }
  return `In ${k}, change it to match the page.`;
}

/** The three things a person can do about a statement that no longer matches Jira. */
function MismatchActions({ p, c, siteUrl, onPages, onDone }) {
  const [mode, setMode] = useState(null); // comment | jira | manual
  const [stillWrong, setStillWrong] = useState(false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const OUTCOME = { commentOnPage: 'page', fixJira: 'jira', ignoreClaim: 'ignore' };
  const run = async (method, extra = {}) => {
    setBusy(true);
    setError(null);
    try {
      const res = await invoke(method, { pageId: p.pageId, claimId: c.id, ...extra });
      if (res?.error) throw new Error(res.error);
      setMode(null);
      onDone?.(OUTCOME[method]); // before the pages change, so the ending replaces the row in one render
      onPages(res.pages);
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setBusy(false);
    }
  };

  if (mode === 'comment') {
    return (
      <div className="act-box">
        <label className="label" htmlFor={`msg-${c.id}`}>
          Comment to add to the page (you can edit it)
        </label>
        <textarea id={`msg-${c.id}`} className="act-box__text" rows={4} value={message} onChange={(e) => setMessage(e.target.value)} disabled={busy} />
        <div className="act-row">
          <button className="btn btn--primary" onClick={() => run('commentOnPage', { message })} disabled={busy || !message.trim()}>
            {busy ? 'Adding…' : 'Add comment to the page'}
          </button>
          <button className="link-btn" onClick={() => setMode(null)} disabled={busy}>
            Cancel
          </button>
          <span className="muted">The page text is not changed. Its author sees the comment.</span>
        </div>
        {error && <p className="error">{error}</p>}
      </div>
    );
  }

  if (mode === 'manual') {
    const checkAgain = async () => {
      setBusy(true);
      setError(null);
      setStillWrong(false);
      try {
        const pages = await invoke('recheckPages');
        const now = (pages || []).find((x) => x.pageId === p.pageId)?.claims?.find((x) => x.id === c.id);
        if (now && now.check?.state === 'mismatch') {
          setStillWrong(true);
        } else {
          setMode(null);
          onDone?.('jira');
        }
        onPages(pages);
      } catch (e) {
        setError(e.message || String(e));
      } finally {
        setBusy(false);
      }
    };
    return (
      <div className="act-box">
        <p className="act-box__q">{manualJiraStep(c)}</p>
        <p className="muted">
          explain2 leaves status and blockers to a person, because changing them is a decision about the work. Change it only if Jira really is wrong.
        </p>
        <div className="act-row">
          <button className="btn btn--subtle" onClick={() => router.open(`${siteUrl}/browse/${c.issueKey}`)} disabled={busy}>
            Open {c.issueKey} in a new tab
          </button>
          <button className="btn btn--primary" onClick={checkAgain} disabled={busy}>
            {busy ? 'Checking…' : 'I changed it. Check again'}
          </button>
          <button className="link-btn" onClick={() => { setMode(null); setStillWrong(false); }} disabled={busy}>
            Cancel
          </button>
        </div>
        {stillWrong && <p className="error">Jira still says {c.check?.jira || 'something different'}. Change it in {c.issueKey}, then check again.</p>}
        {error && <p className="error">{error}</p>}
      </div>
    );
  }

  if (mode === 'jira') {
    return (
      <div className="act-box">
        <p className="act-box__q">
          {c.fix.label} on {c.issueKey}? This changes the ticket in Jira for everyone.
        </p>
        <div className="act-row">
          <button className="btn btn--primary" onClick={() => run('fixJira')} disabled={busy}>
            {busy ? 'Changing…' : 'Yes, change Jira'}
          </button>
          <button className="link-btn" onClick={() => setMode(null)} disabled={busy}>
            Cancel
          </button>
        </div>
        {error && <p className="error">{error}</p>}
      </div>
    );
  }

  return (
    <>
      {c.flag && <Flagged c={c} />}
      <div className="act-row">
        <span className="act-row__q">Which is out of date?</span>
        <button
          className="btn btn--subtle"
          onClick={() => {
            setMessage(correctionText(c)); // no ticket title: those are written for engineers
            setMode('comment');
          }}
        >
          The page
        </button>
        {c.fix ? (
          <button className="btn btn--subtle" onClick={() => setMode('jira')}>
            Jira
          </button>
        ) : (
          <button className="btn btn--subtle" onClick={() => setMode('manual')}>
            Jira
          </button>
        )}
        <button className="link-btn link-btn--quiet" onClick={() => run('ignoreClaim')} disabled={busy}>
          Ignore
        </button>
      </div>
      {error && <p className="error">{error}</p>}
    </>
  );
}

/** What the page says next to what Jira records. */
function Sides({ c }) {
  return (
    <p className="claim__sides">
      <span>
        <span className="label">The page says</span>
        {c.check.page}
      </span>
      <span>
        <span className="label">Jira records</span>
        <strong className="claim__jira">{c.check.jira}</strong>
      </span>
    </p>
  );
}

function ClaimRow({ p, c, siteUrl, onPages, open, onOpen, onDone }) {
  const bad = c.check?.state === 'mismatch' && !c.dismissed;
  if (bad && open) return <Resolver p={p} c={c} siteUrl={siteUrl} onPages={onPages} onClose={() => onOpen(null)} onDone={onDone} />;
  return (
    <li className={`claim ${bad ? 'claim--bad' : ''}`}>
      <div className="claim__head">
        <Pill tone={bad ? 'bad' : c.dismissed ? 'quiet' : c.check?.state === 'match' ? 'good' : 'quiet'}>
          {c.dismissed ? 'Ignored' : bad ? "Doesn't match Jira" : c.check?.state === 'match' ? 'Matches Jira' : 'Could not check'}
        </Pill>
        <span className="claim__field">{FIELD[c.field] || c.field}</span>
        <span className="card__issue">
          <IssueLink siteUrl={siteUrl} issueKey={c.issueKey} />
        </span>
      </div>
      <blockquote className="claim__quote">“{tidyQuote(c.quote)}”</blockquote>
      {c.check?.state === 'mismatch' && <Sides c={c} />}
      {bad && c.flag && <Flagged c={c} />}
      {bad && (
        <div className="act-row">
          <button className="btn btn--primary" onClick={() => onOpen(c.id)}>
            Resolve
          </button>
          <span className="muted small">Review, understand, then decide which side is out of date.</span>
        </div>
      )}
      {c.dismissed && (
        <button className="link-btn" onClick={() => invoke('ignoreClaim', { pageId: p.pageId, claimId: c.id, undo: true }).then((r) => r?.pages && onPages(r.pages))}>
          Stop ignoring
        </button>
      )}
    </li>
  );
}

function Flagged({ c }) {
  return (
    <p className="flagged">
      Comment added to the page {fmtDate(c.flag.at)}.{' '}
      {c.flag.url && (
        <a href={c.flag.url} onClick={(e) => { e.preventDefault(); router.open(c.flag.url); }}>
          See comment
        </a>
      )}
    </p>
  );
}

/* ── Resolving one mismatch: review, understand, decide ───────────────────── */

const STEPS = ['Review', 'Understand', 'Decide'];
const EXPLAIN_FOR = [
  { audience: 'product-manager', label: 'you' },
  { audience: 'business-stakeholder', label: "the page's readers" },
  { audience: 'customer-support', label: 'the support team' },
];

function Resolver({ p, c, siteUrl, onPages, onClose, onDone }) {
  const [step, setStep] = useState(0);
  const [reader, setReader] = useState(EXPLAIN_FOR[0]);
  const [explaining, setExplaining] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);

  const explain = async () => {
    setExplaining(true);
    setError(null);
    setResult(null);
    try {
      const started = await invoke('explainClaim', { pageId: p.pageId, claimId: c.id, audience: reader.audience });
      if (started?.error) throw new Error(started.error);
      setResult({ ...(await waitForJob(started.jobId)), reader });
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setExplaining(false);
    }
  };

  const captions = [
    step > 0 ? `Page: ${c.check.page} · Jira: ${c.check.jira}` : '',
    result ? `For ${result.reader.label}` : step > 1 ? 'Skipped' : 'Optional',
    '',
  ];

  return (
    <li className="claim claim--open">
      <div className="claim__head">
        <Pill tone="bad">Doesn't match Jira</Pill>
        <span className="claim__field">{FIELD[c.field] || c.field}</span>
      </div>

      <TicketBrief siteUrl={siteUrl} issueKey={c.issueKey} summary={p.tickets?.[c.issueKey]?.summary} plain={step !== 1 ? result?.translation?.title : null} />

      <ol className="stepper">
        {STEPS.map((name, i) => (
          <li key={name} className={`stepper__step ${i === step ? 'is-now' : i < step ? 'is-past' : ''}`}>
            <button className="stepper__btn" onClick={() => setStep(i)} aria-current={i === step ? 'step' : undefined}>
              <span className="stepper__dot" aria-hidden="true">{i < step ? '✓' : i + 1}</span>
              <span className="stepper__name">{name}</span>
              <span className="stepper__cap">{captions[i]}</span>
            </button>
          </li>
        ))}
      </ol>

      <div className="stepper__pane">
        {step === 0 && (
          <>
            <blockquote className="claim__quote">“{tidyQuote(c.quote)}”</blockquote>
            <Sides c={c} />
            <p className="muted small">
              From <a href={p.url} onClick={(e) => { e.preventDefault(); router.open(p.url); }}>{p.title}</a>, checked against{' '}
              <IssueLink siteUrl={siteUrl} issueKey={c.issueKey} /> {fmtDate(p.checkedAt)}.
            </p>
          </>
        )}

        {step === 1 && (
          <>
            <p className="muted small">Not sure what Jira means here? Explain {c.issueKey} in plain words, with every sentence linked to where it came from.</p>
            <div className="chips" role="group" aria-label="Explain it for">
              <span className="chips__label">Explain it for</span>
              {EXPLAIN_FOR.map((r) => (
                <button key={r.audience} className={`chip ${reader.audience === r.audience ? 'chip--on' : ''}`} onClick={() => setReader(r)} aria-pressed={reader.audience === r.audience} disabled={explaining}>
                  {r.label}
                </button>
              ))}
              <button className="btn btn--subtle" onClick={explain} disabled={explaining}>
                {explaining ? 'Explaining…' : result ? 'Explain again' : 'Explain it here'}
              </button>
            </div>
            {explaining && <p className="muted small">Reading {c.issueKey}, its Epic, linked work and pages. About half a minute.</p>}
            {result && <InlineExplanation result={result} />}
            {error && <p className="error">{error}</p>}
          </>
        )}

        {step === 2 && <MismatchActions p={p} c={c} siteUrl={siteUrl} onPages={onPages} onDone={onDone} />}
      </div>

      <div className="stepper__nav">
        {step > 0 ? (
          <button className="link-btn" onClick={() => setStep(step - 1)}>← Back</button>
        ) : (
          <button className="link-btn link-btn--quiet" onClick={onClose}>Close</button>
        )}
        {step === 0 && (
          <button className="link-btn" onClick={() => setStep(2)}>Skip to decide</button>
        )}
        {step < 2 ? (
          <button className="btn btn--primary stepper__next" onClick={() => setStep(step + 1)}>Next →</button>
        ) : (
          <button className="link-btn link-btn--quiet stepper__next" onClick={onClose}>Close</button>
        )}
      </div>
    </li>
  );
}

/**
 * What happened after Decide, said plainly. "Handled", not "resolved": a
 * comment leaves the page as it was until its author edits it, and only then
 * does explain2 see the two sides agree.
 */
function Ending({ p, done, live, siteUrl, onPages, handled, remaining, onNext, onBack }) {
  const { c, outcome } = done;
  const open = (url) => (e) => { e.preventDefault(); router.open(url); };
  const agrees = live?.check?.state === 'match';
  const undoIgnore = () =>
    invoke('ignoreClaim', { pageId: p.pageId, claimId: c.id, undo: true }).then((r) => {
      if (r?.pages) { onBack(); onPages(r.pages); }
    });

  const text = {
    page: {
      title: "Comment sent to the page's author",
      lines: [
        <>Comment added to the page{live?.flag?.url && <> · <a href={live.flag.url} onClick={open(live.flag.url)}>See comment</a></>}</>,
        'The page text is unchanged; its author decides the new wording',
        `${c.issueKey} in Jira is unchanged`,
        'explain2 marks it matching once the page is edited',
      ],
    },
    jira: {
      title: 'Jira now matches the page',
      lines: [
        <>{c.fix?.label || 'Changed'} on <IssueLink siteUrl={siteUrl} issueKey={c.issueKey} /></>,
        'The page is unchanged',
        agrees ? 'explain2 checked again: the page and Jira agree' : 'explain2 is checking it again',
      ],
    },
    ignore: {
      title: 'Set aside',
      lines: [
        'Nothing changed on the page or in Jira',
        'Hidden until the page or the ticket changes',
        <button className="link-btn" onClick={undoIgnore}>Stop ignoring</button>,
      ],
    },
  }[outcome];

  const total = handled + remaining;
  return (
    <li className="claim claim--open ending" aria-live="polite">
      <div className="ending__head">
        <span className="ending__mark" aria-hidden="true">✓</span>
        <div>
          <p className="ending__title">{text.title}</p>
          <p className="muted small">
            {p.title} · <IssueLink siteUrl={siteUrl} issueKey={c.issueKey} />
          </p>
        </div>
      </div>
      <blockquote className="claim__quote ending__quote">“{tidyQuote(c.quote)}”</blockquote>
      <p className="label ending__label">What happened</p>
      <ul className="ending__list">
        {text.lines.map((line, i) => <li key={i}>{line}</li>)}
      </ul>
      <div className="ending__progress">
        <p>
          <strong>{handled} of {total}</strong> handled on this page
          <span className="muted small"> · {remaining ? `${remaining} more ${remaining === 1 ? 'needs' : 'need'} attention` : 'nothing left out of step'}</span>
        </p>
        <div className="ending__bar" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={handled}>
          <span style={{ width: `${total ? (handled / total) * 100 : 100}%` }} />
        </div>
      </div>
      <div className="stepper__nav">
        <button className="link-btn" onClick={onBack}>Back to the list</button>
        {remaining ? (
          <button className="btn btn--primary stepper__next" onClick={onNext}>Resolve the next one →</button>
        ) : (
          <button className="btn btn--primary stepper__next" onClick={onBack}>Done</button>
        )}
      </div>
    </li>
  );
}

/** The ticket in one line, kept in view through every step; its plain-words line once explained. */
function TicketBrief({ siteUrl, issueKey, summary, plain }) {
  return (
    <div className="ticket-brief">
      <p className="ticket-brief__line">
        <IssueLink siteUrl={siteUrl} issueKey={issueKey} />
        {summary && <span className="ticket-brief__summary">{summary}</span>}
      </p>
      {plain && (
        <p className="ticket-brief__plain">
          <span className="label">In plain words</span>
          {plain}
        </p>
      )}
    </div>
  );
}

/** The ticket explained, short: the summary sentences with their sources. */
function InlineExplanation({ result }) {
  const t = result.translation || {};
  const cited = (result.sources || []).filter((s) => s.cited);
  const numberOf = Object.fromEntries(cited.map((s, i) => [s.id, i + 1]));
  const byId = Object.fromEntries((result.sources || []).map((s) => [s.id, s]));
  const open = (url) => (e) => { e.preventDefault(); router.open(url); };
  return (
    <div className="inline-ex">
      {t.title && <p className="inline-ex__title">{t.title}</p>}
      <p className="inline-ex__text">
        {(t.explanation || []).map((claim, i) => {
          const nums = (claim.sources || []).map((id) => [id, numberOf[id]]).filter(([, n]) => n);
          return (
            <span key={i} className={claim.kind !== 'confirmed' ? 'sentence sentence--inferred' : 'sentence'} title={claim.kind !== 'confirmed' ? 'Our reading: not stated in the sources' : undefined}>
              {claim.text}
              {nums.map(([id, n]) => (
                <a key={id} className="cite" href={byId[id]?.url} onClick={open(byId[id]?.url)} title={byId[id]?.title}>{n}</a>
              ))}{' '}
            </span>
          );
        })}
      </p>
      {cited.length > 0 && (
        <ol className="inline-ex__sources">
          {cited.map((s, i) => (
            <li key={s.id}>
              <span className="cite cite--static">{i + 1}</span>
              <a href={s.url} onClick={open(s.url)}>{s.title}</a>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function PageCard({ p, siteUrl, onRemoved, onPages }) {
  const [showAll, setShowAll] = useState(false);
  const [openId, setOpenId] = useState(null); // the one mismatch being resolved
  const [done, setDone] = useState(null); // { c, outcome }: the ending shown after Decide
  const [fixed, setFixed] = useState(() => new Set()); // set in Jira during this visit; they now match
  const [error, setError] = useState(null);
  const claims = p.claims || [];
  const bad = claims.filter((c) => c.check?.state === 'mismatch' && !c.dismissed);
  // Handled: a comment went to the page, it was set aside, or Jira was changed to match.
  const handledIds = new Set(claims.filter((c) => (c.check?.state === 'mismatch' && (c.flag || c.dismissed)) || fixed.has(c.id)).map((c) => c.id));
  if (done) handledIds.add(done.c.id); // counted at once, before the refreshed page record arrives
  const needs = bad.filter((c) => !c.flag && !handledIds.has(c.id));

  const finish = (outcome) => {
    const c = claims.find((x) => x.id === openId);
    if (!c) return;
    if (outcome === 'jira') setFixed(new Set([...fixed, c.id]));
    setDone({ c, outcome });
    setOpenId(null);
  };
  const resolveNext = () => {
    const next = needs[0];
    setDone(null);
    setOpenId(next ? next.id : null);
  };
  const rest = claims.filter((c) => !(c.check?.state === 'mismatch' && !c.dismissed));
  const ignored = claims.filter((c) => c.dismissed).length;
  const tone = bad.length ? 'bad' : claims.length ? 'good' : 'quiet';

  const remove = async () => {
    setError(null);
    const res = await invoke('unwatchPage', { pageId: p.pageId });
    if (res?.error) setError(res.error);
    else onRemoved();
  };

  return (
    <article className={`card card--${tone}`}>
      <div className="card__meta">
        <Pill tone={tone}>
          {bad.length ? `${bad.length} ${bad.length === 1 ? 'statement' : 'statements'} out of step` : claims.length ? 'Matches Jira' : 'Nothing to check'}
        </Pill>
        <span className="dot">·</span>
        <span>Confluence page</span>
        <span className="dot">·</span>
        <span>checked {fmtDate(p.checkedAt)}</span>
      </div>
      <h2 className="card__title">
        <a href={p.url} onClick={(e) => { e.preventDefault(); router.open(p.url); }}>
          {p.title}
        </a>
      </h2>
      {claims.length === 0 ? (
        <p className="card__said">
          This page links {p.issueKeys.length} {p.issueKeys.length === 1 ? 'ticket' : 'tickets'} but makes no due date, release, status or blocker
          statements about them that explain2 could check.
        </p>
      ) : (
        <ul className="claims">
          {done && (
            <Ending
              p={p}
              done={done}
              live={claims.find((x) => x.id === done.c.id)}
              siteUrl={siteUrl}
              onPages={onPages}
              handled={handledIds.size}
              remaining={needs.length}
              onNext={resolveNext}
              onBack={() => setDone(null)}
            />
          )}
          {bad.filter((c) => c.id !== done?.c.id).map((c) => (
            <ClaimRow
              key={c.id}
              p={p}
              c={c}
              siteUrl={siteUrl}
              onPages={onPages}
              open={openId === c.id}
              onOpen={(id) => { setDone(null); setOpenId(id); }}
              onDone={finish}
            />
          ))}
          {(showAll || !bad.length) && rest.filter((c) => c.id !== done?.c.id).map((c) => <ClaimRow key={c.id} p={p} c={c} siteUrl={siteUrl} onPages={onPages} />)}
        </ul>
      )}
      <div className="card__foot card__actions">
        {bad.length > 0 && rest.length > 0 && (
          <button className="link-btn" onClick={() => setShowAll(!showAll)} aria-expanded={showAll}>
            {showAll
              ? 'Hide the other statements'
              : `${rest.length - ignored} more ${rest.length - ignored === 1 ? 'statement matches' : 'statements match'} Jira${ignored ? `, ${ignored} ignored` : ''}`}
          </button>
        )}
        <button className="link-btn link-btn--quiet" onClick={remove}>
          Stop watching
        </button>
        {error && <span className="error">{error}</span>}
      </div>
    </article>
  );
}

/**
 * How well explain2 reads pages, measured on a labelled test set. Shown to
 * everyone; Jira admins can run it again.
 */
function EvalLine() {
  const [state, setState] = useState(null);
  const [running, setRunning] = useState(false);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    invoke('getEval').then(setState).catch(() => {});
  }, []);

  const run = async () => {
    setRunning(true);
    setError(null);
    try {
      const res = await invoke('runEval');
      if (res?.error) throw new Error(res.error);
      await waitForJob(res.jobId);
      setState(await invoke('getEval'));
      setOpen(true);
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setRunning(false);
    }
  };

  if (!state) return null;
  const s = state.last?.summary;
  const results = state.last?.results || [];
  const notes = results.filter((r) => r.missed.length || r.extra.length || r.error);
  return (
    <section className="eval">
      <h3>How well explain2 reads pages</h3>
      {s ? (
        <p>
          On {s.cases} test pages written by hand, explain2 found <strong>{s.matched} of {s.expected}</strong> statements ({s.recall}%)
          {s.extra ? (
            <>
              {' '}and listed <strong>{s.extra}</strong> that were not there
            </>
          ) : (
            <> and listed none that were not there</>
          )}
          . The pages also hold {s.decoys} decoys (old plans, goals, meeting dates); code threw out {s.droppedByCode}{' '}
          {s.droppedByCode === 1 ? 'statement' : 'statements'} whose quote or value did not check out. Last run {fmtDate(state.last.at)}.
        </p>
      ) : (
        <p>Not measured yet.</p>
      )}
      <div className="act-row">
        {notes.length > 0 && (
          <button className="link-btn" onClick={() => setOpen(!open)} aria-expanded={open}>
            {open ? 'Hide the details' : `What it got wrong (${notes.length} ${notes.length === 1 ? 'page' : 'pages'})`}
          </button>
        )}
        {state.canRun && (
          <button className="btn btn--subtle" onClick={run} disabled={running}>
            {running ? 'Reading the test pages… (about a minute)' : s ? 'Run the checks again' : 'Run the checks'}
          </button>
        )}
      </div>
      {open && notes.length > 0 && (
        <ul className="eval__notes">
          {notes.map((r) => (
            <li key={r.id}>
              <strong>{r.id}</strong>
              {r.error && <span className="error"> {r.error}</span>}
              {r.missed.length > 0 && <span> missed: {r.missed.join('; ')}.</span>}
              {r.extra.length > 0 && <span> not on the page: {r.extra.join('; ')}.</span>}
            </li>
          ))}
        </ul>
      )}
      {error && <p className="error">{error}</p>}
    </section>
  );
}

function PagesSection({ siteUrl, refreshKey, first }) {
  const [pages, setPages] = useState(null);
  const [link, setLink] = useState('');
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);

  const load = (method = 'getPages') =>
    invoke(method)
      .then((l) => setPages(Array.isArray(l) ? l : []))
      .catch((e) => {
        setError(e.message || String(e));
        setPages([]);
      });
  useEffect(() => {
    load();
  }, [refreshKey]);

  const watch = async (e) => {
    e.preventDefault();
    setError(null);
    setBusy('Reading the page and listing what it says about each ticket…');
    try {
      const res = await invoke('watchPage', { link });
      if (res?.error) throw new Error(res.error);
      await waitForJob(res.jobId);
      setLink('');
      await load();
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(null);
    }
  };

  const recheck = async () => {
    setBusy('Checking every page against Jira…');
    await load('recheckPages');
    setBusy(null);
  };

  const mismatches = (pages || []).reduce((n, p) => n + (p.claims || []).filter((c) => c.check?.state === 'mismatch' && !c.dismissed).length, 0);

  return (
    <section className={`pages ${first ? 'pages--first' : ''}`}>
      <div className="section-head">
        {first ? <h1>Pages explain2 watches</h1> : <h2>Pages explain2 watches</h2>}
        {pages?.length > 0 && (
          <button className="link-btn" onClick={recheck} disabled={!!busy}>
            Check again
          </button>
        )}
      </div>
      <p className="section-sub">
        {pages?.length && mismatches
          ? `${mismatches} ${mismatches === 1 ? 'statement on these pages no longer matches' : 'statements on these pages no longer match'} what Jira records. `
          : ''}
        explain2 reads what a page says about the tickets it links (due dates, releases, status, blockers) and checks each statement against
        Jira when a ticket changes, when the page is edited, and once a day. It changes nothing on its own.
      </p>

      <form className="watch" onSubmit={watch}>
        <input
          type="url"
          className="watch__input"
          placeholder="Paste a Confluence page link"
          value={link}
          onChange={(e) => setLink(e.target.value)}
          disabled={!!busy}
          aria-label="Confluence page link"
        />
        <button className="btn btn--primary" type="submit" disabled={!!busy || !link.trim()}>
          Watch this page
        </button>
      </form>
      {busy && (
        <p className="busy" role="status">
          {busy}
        </p>
      )}
      {error && <p className="error">{error}</p>}

      {pages === null ? (
        <div className="skeleton skeleton--card" />
      ) : pages.length === 0 ? (
        <p className="empty empty--left">No pages yet. Status pages, release notes and plans that link Jira tickets work best.</p>
      ) : (
        <div className="cards">
          {pages.map((p) => (
            <PageCard key={p.pageId} p={p} siteUrl={siteUrl} onRemoved={() => load()} onPages={setPages} />
          ))}
        </div>
      )}
      <EvalLine />
    </section>
  );
}

/* ── Page ─────────────────────────────────────────────────────────────────── */

const TABS = [
  { id: 'attention', label: 'Needs attention', match: (h) => h === 'wrong' || h === 'outdated' },
  { id: 'true', label: 'Still true', match: (h) => h === 'fresh' },
  { id: 'history', label: 'Corrected', match: (h) => h === 'corrected' },
];

/** Today's AI use on this site, against the daily cap. Quiet unless it is getting close. */
function UsageLine() {
  const [usage, setUsage] = useState(null);
  useEffect(() => {
    invoke('getUsage').then(setUsage).catch(() => {});
  }, []);
  if (!usage?.limit) return null;
  const pct = Math.min(100, Math.round((usage.used / usage.limit) * 100));
  return (
    <p className={`usage ${pct >= 80 ? 'usage--high' : ''}`}>
      AI used today: {pct}% of this site's daily limit
      {pct >= 100 ? ' — new explanations will work again after midnight UTC.' : '.'}
    </p>
  );
}

function App() {
  const [siteUrl, setSiteUrl] = useState('');
  const [ledger, setLedger] = useState(null);
  const [error, setError] = useState(null);
  const [tab, setTab] = useState(null);
  const [pagesKey, setPagesKey] = useState(0);

  const load = () => {
    setError(null);
    invoke('getLedger')
      .then((l) => setLedger(Array.isArray(l) ? l : []))
      .catch((e) => {
        setError(e.message || String(e));
        setLedger([]);
      });
  };

  useEffect(() => {
    view.theme?.enable?.().catch(() => {});
    view.getContext().then((c) => setSiteUrl(c?.siteUrl || '')).catch(() => {});
    load();
  }, []);

  const list = useMemo(
    () => (ledger || []).slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))),
    [ledger]
  );
  const byId = useMemo(() => Object.fromEntries(list.map((s) => [s.id, s])), [list]);
  const counts = list.reduce((acc, s) => ({ ...acc, [healthOf(s)]: (acc[healthOf(s)] || 0) + 1 }), {});
  const tabCount = (t) => list.filter((s) => t.match(healthOf(s))).length;

  // Open on the most useful tab: what needs attention, otherwise what is true.
  const activeTab = tab || (tabCount(TABS[0]) ? 'attention' : 'true');
  const shown = list.filter((s) => TABS.find((t) => t.id === activeTab).match(healthOf(s)));

  if (ledger === null) {
    return (
      <main className="page">
        <div className="skeleton skeleton--title" />
        <div className="skeleton" />
        <div className="skeleton skeleton--card" />
      </main>
    );
  }

  return (
    <main className="page">
      <SampleCorner siteUrl={siteUrl} onLoaded={() => { load(); setPagesKey((k) => k + 1); }} />

      {list.length === 0 ? (
        <>
          <PagesSection siteUrl={siteUrl} refreshKey={pagesKey} first />
          <section className="shared-empty">
            <h2>Updates shared from tickets</h2>
            <p className="muted">
              None yet. When someone shares an explanation from a ticket's explain2 panel, it shows up here, and explain2 keeps checking it against Jira the same way.
            </p>
          </section>
        </>
      ) : (
        <>
          <Headline counts={counts} total={list.length} />
          <nav className="tabs" aria-label="Filter updates">
            {TABS.map((t) => (
              <button
                key={t.id}
                className={`tab ${activeTab === t.id ? 'tab--active' : ''} tab--${t.id}`}
                onClick={() => setTab(t.id)}
                aria-pressed={activeTab === t.id}
              >
                {t.label}
                <span className={`tab__count ${t.id === 'attention' && tabCount(t) ? 'tab__count--hot' : ''}`}>{tabCount(t)}</span>
              </button>
            ))}
            <button className="link-btn refresh" onClick={() => { setLedger(null); load(); }}>
              Check again
            </button>
          </nav>

          {shown.length === 0 ? (
            <p className="empty">
              {activeTab === 'attention'
                ? 'Nothing needs attention. Every update still matches Jira.'
                : activeTab === 'true'
                ? 'No updates are currently marked as still true.'
                : 'No updates have been corrected yet.'}
            </p>
          ) : (
            <div className="cards">
              {shown.map((s) => (
                <UpdateCard key={s.id} s={s} siteUrl={siteUrl} byId={byId} />
              ))}
            </div>
          )}

          <PagesSection siteUrl={siteUrl} refreshKey={pagesKey} />
        </>
      )}

      {error && <p className="error">Could not load updates: {error}</p>}
      <UsageLine />
    </main>
  );
}

createRoot(document.getElementById('root')).render(<App />);
