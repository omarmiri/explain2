import React, { useEffect, useState } from 'react';
import { humanDates } from '../../lib/dates';
import ForgeReconciler, {
  Box,
  Button,
  ButtonGroup,
  Heading,
  Inline,
  Label,
  Link,
  List,
  ListItem,
  Lozenge,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Strong,
  Text,
  TextArea,
  Toggle,
  xcss,
} from '@forge/react';
import { invoke } from '@forge/bridge';

const SECTION_TITLES = {
  explanation: 'In plain English',
  whyItMatters: 'Why it matters',
  customerImpact: 'Who is affected',
  risks: 'Risks and unknowns',
  progress: 'Where it stands',
};

const selectStyle = xcss({ width: '240px' });
const cardStyle = xcss({
  padding: 'space.150',
  borderRadius: 'border.radius',
  backgroundColor: 'color.background.neutral.subtle',
});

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

const fmtDate = (iso) => (iso ? humanDates(iso.slice(0, 10)) : '');
const READER = {
  executive: 'an executive',
  'product-manager': 'a product manager',
  'business-stakeholder': 'a business stakeholder',
  'customer-support': 'the support team',
  'project-manager': 'a project manager',
};
const readerOf = (s) => READER[s.audience] || `a ${String(s.audienceLabel || 'reader').toLowerCase()}`;

/** One sentence with its confirmed/inferred marker and source ids. */
const Claim = ({ claim }) => (
  <Inline space="space.100" alignBlock="start">
    <Lozenge appearance={claim.kind === 'confirmed' ? 'success' : 'moved'}>{claim.kind === 'confirmed' ? 'Confirmed' : 'Inferred'}</Lozenge>
    <Text>
      {claim.text} {claim.sources.length ? `[${claim.sources.join(', ')}]` : ''}
    </Text>
  </Inline>
);

/* ── A published update whose facts changed ─────────────────────────────── */

const StaleUpdate = ({ statement, onCorrected }) => {
  const [drafting, setDrafting] = useState(false);
  const [draft, setDraft] = useState(null); // { jobId, headline, message, askOwner }
  const [message, setMessage] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [posting, setPosting] = useState(false);
  const [error, setError] = useState(null);

  const wrong = statement.health === 'wrong';

  const startDraft = async () => {
    setDrafting(true);
    setError(null);
    try {
      const started = await invoke('draftCorrection', { statementId: statement.id });
      if (started.error) throw new Error(started.error);
      const result = await waitForJob(started.jobId);
      setDraft({ jobId: started.jobId, ...result });
      setMessage(result.message);
    } catch (e) {
      setError(e.message);
    } finally {
      setDrafting(false);
    }
  };

  const post = async () => {
    setPosting(true);
    setError(null);
    try {
      const res = await invoke('publishCorrection', { statementId: statement.id, jobId: draft.jobId, message });
      if (res.error) throw new Error(res.error);
      setConfirming(false);
      onCorrected();
    } catch (e) {
      setError(e.message);
    } finally {
      setPosting(false);
    }
  };

  return (
    <SectionMessage
      appearance={wrong ? 'error' : 'warning'}
      title={wrong ? 'An update you shared is now wrong' : 'An update you shared is out of date'}
    >
      <Stack space="space.100">
        <Text>
          On {fmtDate(statement.createdAt)}, {readerOf(statement)} was told: <Strong>“{humanDates(statement.title)}”</Strong>. Since then in Jira:
        </Text>
        <List type="unordered">
          {statement.drift.map((d, i) => (
            <ListItem key={i}>
              <Text>
                <Strong>{d.label}</Strong>: {humanDates(String(d.was))} → {humanDates(String(d.now))}. {d.note}
              </Text>
            </ListItem>
          ))}
        </List>

        {!draft && (
          <Inline space="space.100" alignBlock="center">
            <Button appearance={wrong ? 'danger' : 'default'} onClick={startDraft} isDisabled={drafting}>
              Draft a correction
            </Button>
            {drafting && <Spinner size="small" />}
          </Inline>
        )}

        {draft && (
          <Stack space="space.100">
            <Text>
              <Strong>{draft.headline}</Strong>
            </Text>
            <TextArea value={message} onChange={(e) => setMessage(e.target.value)} resize="vertical" />
            {draft.askOwner?.length > 0 && (
              <Stack space="space.050">
                <Text>
                  <Strong>Check with the engineering owner first:</Strong>
                </Text>
                <List type="unordered">
                  {draft.askOwner.map((q, i) => (
                    <ListItem key={i}>
                      <Text>{q}</Text>
                    </ListItem>
                  ))}
                </List>
              </Stack>
            )}
            <ButtonGroup>
              <Button appearance="primary" onClick={() => setConfirming(true)} isDisabled={!message.trim()}>
                Post correction…
              </Button>
              <Button onClick={() => setDraft(null)}>Discard draft</Button>
            </ButtonGroup>
          </Stack>
        )}

        {error && <Text>⚠️ {error}</Text>}
      </Stack>

      <ModalTransition>
        {confirming && (
          <Modal onClose={() => setConfirming(false)}>
            <ModalHeader>
              <ModalTitle>Post this correction?</ModalTitle>
            </ModalHeader>
            <ModalBody>
              <Text>
                It will be added as a comment from you on this issue, visible to everyone who can see it. The original update will be marked as
                corrected in the Muggle ledger.
              </Text>
            </ModalBody>
            <ModalFooter>
              <Button onClick={() => setConfirming(false)}>Cancel</Button>
              <Button appearance="primary" onClick={post} isDisabled={posting}>
                {posting ? 'Posting…' : 'Post correction'}
              </Button>
            </ModalFooter>
          </Modal>
        )}
      </ModalTransition>
    </SectionMessage>
  );
};

/* ── The panel ───────────────────────────────────────────────────────────── */

const App = () => {
  const [audiences, setAudiences] = useState([]);
  const [audience, setAudience] = useState(null);
  const [statements, setStatements] = useState(null);
  const [loading, setLoading] = useState(false);
  const [job, setJob] = useState(null); // { jobId, result } | { error }
  const [showOriginal, setShowOriginal] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [published, setPublished] = useState(null);

  const loadStatements = () =>
    invoke('getStatements')
      .then(setStatements)
      .catch(() => setStatements([]));

  useEffect(() => {
    invoke('getAudiences').then((list) => {
      setAudiences(list);
      setAudience(list.find((a) => a.value === 'product-manager') || list[0]);
    });
    loadStatements();
  }, []);

  const run = async () => {
    setLoading(true);
    setJob(null);
    setPublished(null);
    try {
      const started = await invoke('translate', { audience: audience?.value });
      if (started?.error) throw new Error(started.error);
      setJob({ jobId: started.jobId, result: await waitForJob(started.jobId) });
    } catch (e) {
      setJob({ error: e.message || String(e) });
    } finally {
      setLoading(false);
    }
  };

  const publish = async () => {
    setPublishing(true);
    try {
      const res = await invoke('publish', { jobId: job.jobId });
      if (res.error) throw new Error(res.error);
      setPublished(res.statement);
      setConfirming(false);
      loadStatements();
    } catch (e) {
      setJob({ ...job, publishError: e.message });
      setConfirming(false);
    } finally {
      setPublishing(false);
    }
  };

  const result = job?.result;
  const t = result?.translation;
  const active = (statements || []).filter((s) => s.status !== 'corrected');
  const stale = active.filter((s) => s.health !== 'fresh');
  const fresh = active.filter((s) => s.health === 'fresh');
  const cited = result?.sources.filter((s) => s.cited) || [];
  const uncited = result?.sources.filter((s) => !s.cited) || [];

  return (
    <Stack space="space.200">
      {/* Published updates that are no longer true come first. */}
      {stale.map((s) => (
        <StaleUpdate key={s.id} statement={s} onCorrected={loadStatements} />
      ))}
      {fresh.length > 0 && (
        <Inline space="space.100" alignBlock="center">
          <Lozenge appearance="success">Still accurate</Lozenge>
          <Text>
            {fresh.length === 1
              ? 'The update shared about this issue still matches Jira.'
              : `All ${fresh.length} updates shared about this issue still match Jira.`}
          </Text>
        </Inline>
      )}

      <Stack space="space.050">
        <Label labelFor="audience">Explain this for</Label>
        <Inline space="space.100" alignBlock="center">
          <Box xcss={selectStyle}>
            <Select inputId="audience" options={audiences} value={audience} onChange={setAudience} isDisabled={loading} />
          </Box>
          <Button appearance="primary" onClick={run} isDisabled={loading || !audience}>
            {result ? 'Translate again' : 'Translate'}
          </Button>
        </Inline>
      </Stack>

      {loading && (
        <Inline space="space.100" alignBlock="center">
          <Spinner size="small" />
          <Text>Reading the ticket, its Epic and related Confluence pages…</Text>
        </Inline>
      )}

      {job?.error && (
        <SectionMessage appearance="error" title="Muggle could not translate this ticket">
          <Text>{job.error}</Text>
        </SectionMessage>
      )}

      {t && (
        <Stack space="space.200">
          <Heading size="small">{t.title}</Heading>
          <Text>
            For a {result.audienceLabel.toLowerCase()} · {result.stats.confirmed} confirmed, {result.stats.inferred} inferred
            {result.stats.downgraded ? ` · ${result.stats.downgraded} unsupported claim${result.stats.downgraded > 1 ? 's' : ''} marked inferred` : ''}
          </Text>

          {Object.entries(SECTION_TITLES).map(([key, title]) =>
            t[key]?.length ? (
              <Stack key={key} space="space.075">
                <Text>
                  <Strong>{title}</Strong>
                </Text>
                {t[key].map((c, i) => (
                  <Claim key={i} claim={c} />
                ))}
              </Stack>
            ) : null
          )}

          {t.glossary?.length > 0 && (
            <Stack space="space.075">
              <Text>
                <Strong>Terms explained</Strong>
              </Text>
              <List type="unordered">
                {t.glossary.map((g, i) => (
                  <ListItem key={i}>
                    <Text>
                      <Strong>{g.term}</Strong>: {g.meaning}
                    </Text>
                  </ListItem>
                ))}
              </List>
            </Stack>
          )}

          {t.missingContext?.length > 0 && (
            <SectionMessage appearance="warning" title="What the sources don't say">
              <List type="unordered">
                {t.missingContext.map((m, i) => (
                  <ListItem key={i}>
                    <Text>{m}</Text>
                  </ListItem>
                ))}
              </List>
            </SectionMessage>
          )}

          <Stack space="space.075">
            <Text>
              <Strong>Sources</Strong>
            </Text>
            <List type="unordered">
              {cited.map((s) => (
                <ListItem key={s.id}>
                  <Text>
                    [{s.id}]{' '}
                    <Link href={s.url} openNewTab>
                      {s.title}
                    </Link>
                  </Text>
                </ListItem>
              ))}
            </List>
            {uncited.length > 0 && <Text>Also read, not relied on: {uncited.map((s) => s.title).join('; ')}</Text>}
          </Stack>

          <Inline space="space.100" alignBlock="center">
            <Toggle id="orig" isChecked={showOriginal} onChange={() => setShowOriginal(!showOriginal)} />
            <Label labelFor="orig">Show original technical wording</Label>
          </Inline>
          {showOriginal && (
            <Box xcss={cardStyle}>
              <Stack space="space.050">
                <Text>
                  <Strong>{result.original.title}</Strong>
                </Text>
                <Text>{result.original.description || '(no description)'}</Text>
              </Stack>
            </Box>
          )}

          {published ? (
            <SectionMessage appearance="success" title="Published and being watched">
              <Text>
                Posted as a comment. Muggle will flag it here and on the Muggle page if the due date, release, blockers or status change.
              </Text>
            </SectionMessage>
          ) : (
            <Inline space="space.100" alignBlock="center">
              <Button appearance="primary" onClick={() => setConfirming(true)}>
                Publish as comment…
              </Button>
              <Text>
                {result.meta.model} · {(result.meta.ms / 1000).toFixed(1)}s
              </Text>
            </Inline>
          )}
          {job.publishError && <Text>⚠️ {job.publishError}</Text>}
        </Stack>
      )}

      <ModalTransition>
        {confirming && result && (
          <Modal onClose={() => setConfirming(false)}>
            <ModalHeader>
              <ModalTitle>Publish this update?</ModalTitle>
            </ModalHeader>
            <ModalBody>
              <Stack space="space.100">
                <Text>
                  “{t.title}” will be posted as a comment from you, visible to everyone who can see this issue. The original ticket is not changed.
                </Text>
                <Text>
                  Muggle will then watch the facts it relies on — status <Strong>{result.original.facts.status || '—'}</Strong>, due date{' '}
                  <Strong>{result.original.facts.dueDate || 'none'}</Strong>, release{' '}
                  <Strong>{result.original.facts.fixVersions?.join(', ') || 'none'}</Strong> and blockers — and tell you if they change.
                </Text>
              </Stack>
            </ModalBody>
            <ModalFooter>
              <Button onClick={() => setConfirming(false)}>Cancel</Button>
              <Button appearance="primary" onClick={publish} isDisabled={publishing}>
                {publishing ? 'Publishing…' : 'Publish'}
              </Button>
            </ModalFooter>
          </Modal>
        )}
      </ModalTransition>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
