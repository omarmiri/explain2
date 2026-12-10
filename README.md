# explain2

**Know what's changed. Understand why. Decide what happens next.**

explain2 is an Atlassian Forge app that notices when Confluence roadmaps and status pages stop matching Jira. It explains what changed in plain language and helps you fix the right record, always with a person's approval. It was built for [Codegeist 2026](https://codegeist2026.devpost.com/).

Every organization keeps two versions of reality. A Confluence roadmap promises a feature in Platform 4.3; in Jira the work moved to 4.4 two weeks ago, and nobody updated the page. explain2 closes that gap. It's built for program managers, product managers and support leads, so they get the engineering context without having to become Jira experts.

## What it does

- **Detects drift.** explain2 reads a watched Confluence page and finds the checkable statements it makes about linked Jira tickets: due dates, releases, status and blockers. It compares each one with the ticket's current state. Pages are re-checked when the page is edited, when a linked ticket or issue link changes, and once a day.
- **Shows it where people read.** On every watched Confluence page, the byline says whether the page still matches Jira (for example, "explain2 · 3 no longer match Jira"). One click lists what the page says next to what Jira says now.
- **Explains the ticket.** It explains a ticket for the reader you choose: you, the page's readers, or the support team. Every sentence cites its Jira or Confluence source, and anything inferred is labelled as an inference.
- **Leaves the decision to a person.** explain2 doesn't assume Jira is right. You decide which side is out of date. It then drafts a comment for the page's author, or makes a one-click due-date or release change in Jira. Status and blocker fixes stay with a person in Jira, and explain2 guides that step. Nothing changes until someone approves it.
- **Keeps shared explanations current.** Explanations shared from a ticket's panel are watched too.
- **Answers in Rovo.** The explain2 agent answers questions such as "Which of our pages no longer match Jira?", explains a ticket for a given reader, and starts watching a page you paste in.

## The model reads, code verifies, people decide

Forge LLM lists the candidate statements on a page, each with a quote. Code then throws out any statement whose quote isn't on the page word for word, whose ticket isn't linked from the page, or whose value doesn't appear in its own quote. The comparison with Jira happens entirely in code; the model never declares a mismatch on its own. Ticket explanations follow the same rule: the model must cite source ids, and code drops any claim whose source wasn't actually retrieved.

Reading accuracy is measured, not assumed. `src/lib/evalset.js` holds 13 hand-labelled status pages written the way people really write them. They include decoys that look like statements but must be left alone: history, goals, meeting dates, and sentences that don't say which ticket they mean. "How well explain2 reads pages" on the explain2 page runs the real reading path over this set and scores it in code. On the last run (9 December 2026), it found all 35 statements, listed none that weren't there, and left all 11 decoys alone. It's our own test set, so this doesn't prove the reader is perfect, but it shows at once when a change makes reading worse.

## Try it

Install the app on a Jira and Confluence site. Your site admin has to do this. Then:

1. In Jira, open **Apps → explain2** and choose **Sample projects → Tidewater Streams**.
   - This builds a real Jira project and a Confluence customer roadmap that has drifted from it.
   - Tidewater is a fictional managed-Kafka company. Its tickets are adapted from real Apache Kafka issues (Apache License 2.0).
2. The roadmap makes three promises that Jira no longer backs up:
   - a release that slipped
   - work described as unblocked that is blocked
   - a feature called done that is still in progress
3. Open a mismatch and go through **Review → Understand → Decide**.
4. Open the roadmap in Confluence and click **explain2** in the byline.

A second sample, *Patient Onboarding Portal*, has a single weekly status page. Either sample can be reset from the same menu.

## Built on Forge

- Jira issue panel and Jira global page, both Custom UI (React)
- Confluence content byline item, whose label is set per page and per viewer through dynamic properties, plus a Confluence global page
- Product triggers on issue updates, issue links and Confluence page updates, plus a daily scheduled re-check
- A Forge Events queue with a 300-second consumer for model calls
- Forge LLM for reading pages and explaining tickets
- Forge KVS for the ledger, the watched pages, and an index from each ticket to the pages that mention it, so a Jira change re-checks only the pages it affects
- A Rovo agent with three actions
- Permission checks that fail closed: anything shown or cited is first checked against the viewer's own Jira and Confluence permissions
- A per-site daily AI budget

No external backend. No data leaves Atlassian's platform.

## Project layout

```
app/
  manifest.yml            Forge modules, triggers, Rovo agent, permissions
  src/index.js            resolvers, triggers, queue consumer, Rovo actions
  src/lib/claims.js       reading statements from a page and checking them in code
  src/lib/pages.js        fetching and watching pages, and the ticket → page index
  src/lib/ledger.js       explanations shared from tickets and the facts they rested on
  src/lib/translate.js    reader-specific ticket explanations with citations
  src/lib/access.js       permission checks
  src/lib/eval*.js        the labelled test set and its scorer
  src/lib/sample.js       sample projects (data in src/lib/samples/)
  static/ledger/          Jira global page (React)
  static/panel/           Jira issue panel (React)
  static/confluence/      Confluence byline popup and global page (React)
  test/                   node:test suites, with Forge stubs
```

## Develop

You'll need Node.js 22 or later and the [Forge CLI](https://developer.atlassian.com/platform/forge/getting-started/).

```sh
cd app
npm install
npm test               # bundle with esbuild and run node:test
npm run build:ui       # build the three Custom UI bundles
forge register         # first time only: gives your copy its own app id
forge deploy
forge install          # pick Jira, then repeat for Confluence
```

Module keys in `manifest.yml` still use the project's working name, `muggle-*`. They're internal identifiers; renaming them would break existing installs.

## License

[MIT](LICENSE). The sample tickets adapted from Apache Kafka issues remain under the Apache License 2.0, as noted in each ticket.
