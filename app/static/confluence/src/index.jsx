import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { invoke, router, view } from '@forge/bridge';

/*
 * explain2 in Confluence. One bundle for two places:
 *  - the page byline ("explain2 · 2 no longer match Jira"), which opens this
 *    as a popup about the page being read;
 *  - Confluence's Apps menu, which points people to the explain2 page in Jira.
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const fmtDate = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
};

const open = (url) => url && router.open(url);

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

function Loading() {
  return (
    <div className="pop">
      <div className="skeleton skeleton--title" />
      <div className="skeleton" />
      <div className="skeleton" />
    </div>
  );
}

/** One statement on the page that Jira no longer supports. */
function Mismatch({ c }) {
  const handled = c.flagged || c.dismissed;
  return (
    <li className={`claim ${handled ? 'claim--handled' : ''}`}>
      <p className="claim__quote">The page says “{c.quote}”</p>
      <p className="claim__jira">
        In Jira, {c.issueKey}: {c.jira}
      </p>
      {c.flagged && <p className="claim__note">A correction has been suggested to the page's author.</p>}
    </li>
  );
}

function NotWatched({ onWatched }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const watch = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await invoke('watchThisPage');
      if (res?.error) throw new Error(res.error);
      await waitForJob(res.jobId);
      onWatched();
    } catch (e) {
      setError(e.message || String(e));
      setBusy(false);
    }
  };
  return (
    <div className="pop">
      <span className="badge badge--quiet">Not watched yet</span>
      <h2>Does this page still match Jira?</h2>
      <p>
        explain2 can find what this page says about its linked Jira tickets (due dates, releases, status and blockers) and let you know
        when Jira stops agreeing.
      </p>
      <div className="row">
        <button className="btn btn--primary" onClick={watch} disabled={busy}>
          {busy ? 'Reading the page…' : 'Watch this page'}
        </button>
        {busy && <span className="muted small">About half a minute.</span>}
      </div>
      {error && <p className="error">{error}</p>}
    </div>
  );
}

function Byline() {
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  const load = () => {
    setError(null);
    invoke('getPageStatus')
      .then(setStatus)
      .catch((e) => setError(e.message || String(e)));
  };
  useEffect(load, []);

  if (error) return <div className="pop"><p className="error">explain2 could not check this page: {error}</p></div>;
  if (!status) return <Loading />;
  if (!status.readable) return <div className="pop"><p className="muted">explain2 has nothing to show you about this page.</p></div>;
  if (!status.watched) return <NotWatched onWatched={() => { setStatus(null); load(); }} />;

  const bad = status.claims.filter((c) => c.state === 'mismatch' && !c.dismissed);
  const checked = status.claims.length;
  const decide = status.explain2Page && (
    <button className="btn btn--primary" onClick={() => open(status.explain2Page)}>
      {bad.length ? 'Decide on the explain2 page' : 'Open the explain2 page'}
    </button>
  );

  return (
    <div className="pop">
      {bad.length ? (
        <>
          <span className="badge badge--bad">{bad.length === 1 ? '1 statement no longer matches Jira' : `${bad.length} statements no longer match Jira`}</span>
          <h2>This page may be out of date</h2>
          <ul className="claims">
            {bad.map((c) => <Mismatch key={c.id} c={c} />)}
          </ul>
          <p className="muted small">Either side may be the one that's out of date. The page's author decides which to fix.</p>
        </>
      ) : (
        <>
          <span className="badge badge--good">Matches Jira</span>
          <h2>This page still matches Jira</h2>
          <p>
            {checked === 1
              ? 'The one statement explain2 checks here agrees with its ticket.'
              : checked
              ? `All ${checked} statements explain2 checks here agree with their tickets.`
              : 'explain2 found no statements about linked Jira tickets on this page.'}
          </p>
        </>
      )}
      <div className="row">
        {decide}
        <span className="muted small">
          Checked {fmtDate(status.checkedAt) || 'recently'}. explain2 checks again when this page or its tickets change.
        </span>
      </div>
    </div>
  );
}

function Home() {
  const [url, setUrl] = useState(null);
  useEffect(() => {
    invoke('getPageStatus')
      .then((s) => setUrl(s?.explain2Page || ''))
      .catch(() => setUrl(''));
  }, []);
  return (
    <main className="home">
      <h1>explain2</h1>
      <p>
        explain2 checks what your Confluence pages say about Jira work (due dates, releases, status and blockers) and tells you when the
        two stop agreeing.
      </p>
      <p>
        On any page, look for <strong>explain2</strong> next to the author's name to see whether that page still matches Jira, or to
        start watching it.
      </p>
      <p>Everything else, from the list of mismatches to deciding which side to fix, lives on the explain2 page in Jira.</p>
      <div className="row">
        <button className="btn btn--primary" onClick={() => open(url)} disabled={!url}>
          Open the explain2 page in Jira
        </button>
      </div>
    </main>
  );
}

function App() {
  const [type, setType] = useState(null);
  useEffect(() => {
    view.theme?.enable?.().catch(() => {});
    view
      .getContext()
      .then((c) => setType(c?.extension?.type || 'confluence:contentBylineItem'))
      .catch(() => setType('confluence:contentBylineItem'));
  }, []);
  if (!type) return <Loading />;
  return type === 'confluence:globalPage' ? <Home /> : <Byline />;
}

createRoot(document.getElementById('root')).render(<App />);
