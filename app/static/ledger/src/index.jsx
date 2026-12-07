import React, { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { invoke, router, view } from '@forge/bridge';
import { humanDates } from '../../../src/lib/dates';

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

const SAMPLE_STEPS = [
  { step: 'project', label: 'Creating the Jira project and releases' },
  { step: 'issues', label: 'Writing the Epic, stories, bug and task' },
  { step: 'workflow', label: 'Moving work along and adding comments' },
  { step: 'confluence', label: 'Writing the Confluence goals and architecture pages' },
];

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
const fmtDate = (iso) => (iso ? humanDates(String(iso).slice(0, 10)) : '');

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

function SampleCard({ siteUrl, onLoaded, compact }) {
  const [state, setState] = useState(undefined);
  const [running, setRunning] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    invoke('getSampleState').then(setState).catch(() => setState(null));
  }, []);

  const load = async () => {
    setError(null);
    try {
      for (let i = 0; i < SAMPLE_STEPS.length; i++) {
        setRunning(i);
        const res = await invoke('runSampleStep', { step: SAMPLE_STEPS[i].step });
        if (!res?.ok) throw new Error(res?.error || 'Something went wrong.');
      }
      setState(await invoke('getSampleState'));
      onLoaded?.();
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setRunning(null);
    }
  };

  if (state === undefined) return null;
  const story = state?.issues?.auth;

  if (state?.loadedAt && compact) {
    return (
      <p className="sample-line">
        Sample project loaded. Try it: translate <IssueLink siteUrl={siteUrl} issueKey={story} /> for a product manager, publish, then move its due date.{' '}
        <button className="link-btn" onClick={load} disabled={running !== null}>
          {running !== null ? `${SAMPLE_STEPS[running].label}…` : 'Reset sample'}
        </button>
        {error && <span className="error"> {error}</span>}
      </p>
    );
  }

  return (
    <section className="sample">
      <div>
        <h3>{state?.loadedAt ? 'The sample project is ready' : 'See it work on a sample project'}</h3>
        {state?.loadedAt ? (
          <p>
            Open <IssueLink siteUrl={siteUrl} issueKey={story} />, translate it for a product manager in the explain2 panel and publish. Then move its due date and come back here.
          </p>
        ) : (
          <p>
            Adds a small patient-portal project: technical tickets about sign-in, integrations and an outage, plus the Confluence pages that explain why they matter. Takes about half a minute.
          </p>
        )}
        {running !== null && (
          <div className="progress" role="status">
            <div className="progress__bar" style={{ width: `${((running + 0.5) / SAMPLE_STEPS.length) * 100}%` }} />
            <span>{SAMPLE_STEPS[running].label}…</span>
          </div>
        )}
        {error && <p className="error">{error}</p>}
      </div>
      <button className="btn btn--primary" onClick={load} disabled={running !== null}>
        {running !== null ? 'Working…' : state?.loadedAt ? 'Load it again' : 'Load sample project'}
      </button>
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
      <Headline counts={counts} total={list.length} />

      {list.length === 0 ? (
        <SampleCard siteUrl={siteUrl} onLoaded={load} />
      ) : (
        <>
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

          <SampleCard siteUrl={siteUrl} onLoaded={load} compact />
        </>
      )}

      {error && <p className="error">Could not load updates: {error}</p>}
      <UsageLine />
    </main>
  );
}

createRoot(document.getElementById('root')).render(<App />);
