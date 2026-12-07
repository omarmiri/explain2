import { day, humanDates, monthOf } from './util';

/*
 * The second sample: Tidewater Streams, a fictional company that runs Apache
 * Kafka as a managed service. Its tickets are adapted from real Apache Kafka
 * issues (Apache License 2.0; each names its source), and the customer
 * roadmap page makes promises the way such pages do. Three of them no longer
 * match Jira, and each mirrors a slip that really happened upstream:
 * rack-aware partitioning moved from 4.3 to 4.4, assignment offload is held
 * up by work still open, and tiered-storage follower fetch was called done
 * before a bug in it turned up.
 */

const SOURCE = (key) => `\n\n_Adapted from Apache Kafka ${key} (https://issues.apache.org/jira/browse/${key}), Apache License 2.0._`;

const ISSUES = [
  {
    id: 'epic',
    type: 'Epic',
    summary: 'Platform 4.x: bring Kafka 4.3 and 4.4 features to managed clusters',
    priority: 'High',
    due: 60,
    description:
      'Upgrade every managed cluster to the Kafka 4.3 line, then 4.4, and switch on the features customers have asked for.\n\n' +
      '* Rack-aware partitioning in the managed producer (lower cross-zone transfer charges)\n' +
      '* Group coordinator assignment batching and offload (faster rebalances for very large consumer groups)\n' +
      '* Follower fetch from the last tiered offset (faster broker recovery on tiered-storage clusters)\n' +
      '* Broker cordoning for maintenance windows\n' +
      '* private_key_jwt client assertion for OAuth clients\n\n' +
      'The customer roadmap page in the Tidewater Streams Confluence space is what account managers send to customers.',
  },
  {
    id: 'rack',
    type: 'Story',
    parent: 'epic',
    summary: 'Enable rack-aware partitioning in the managed producer (KIP-1123)',
    priority: 'High',
    due: 40,
    version: 'Platform 4.4',
    status: 'In Progress',
    description:
      'Make BuiltInPartitioner aware of client.rack and broker racks so producers prefer partitions whose leader is in their own availability zone.\n\n' +
      '*Scope*\n' +
      '* Requires brokers on 4.4 (upstream fix version moved from 4.3 to 4.4)\n' +
      '* Default partitioner.rack.aware=true for new clusters, opt-in for existing ones\n' +
      '* Per-topic metric for bytes sent to brokers outside client.rack (upstream KAFKA-21375, still open)\n\n' +
      '*Acceptance criteria*\n' +
      '* Cross-AZ producer traffic down at least 60% on the 3-AZ reference cluster\n' +
      '* No skew above 15% across partitions under the default sticky batch size' +
      SOURCE('KAFKA-19193'),
    comment: 'Upstream merged this for 4.4, not 4.3. Moving our fix version to Platform 4.4; the 4.3 rollout goes ahead without it.',
  },
  {
    id: 'batching',
    type: 'Story',
    parent: 'epic',
    summary: 'Roll out group coordinator assignment batching and offload (KIP-1263)',
    priority: 'High',
    due: 24,
    version: 'Platform 4.3',
    status: 'In Progress',
    description:
      'Batch member assignment computation in the group coordinator and offload it from the request handler threads, so a rebalance of a 5,000-member consumer group no longer stalls the coordinator.\n\n' +
      '* Upstream: 25 sub-tasks, 4 still open\n' +
      '* group.coordinator.assignment.offload.enable behind a cluster-level flag\n' +
      '* Roll out to the three largest customer clusters first' +
      SOURCE('KAFKA-20209'),
  },
  {
    id: 'soak',
    type: 'Task',
    summary: 'Load-test assignment offload on the 2,000-group soak cluster',
    priority: 'High',
    due: 15,
    description:
      'Replay last Black Friday\'s consumer-group churn (2,000 groups, 40k members) against a 4.3 soak cluster with offload on and off.\n' +
      'Pass: p99 rebalance under 8s, no coordinator request-queue saturation. Needs the soak cluster back from the capacity team.',
  },
  {
    id: 'tiered',
    type: 'Story',
    parent: 'epic',
    summary: 'Follower fetch from last tiered offset (KIP-1023) on tiered-storage clusters',
    priority: 'Medium',
    due: 12,
    version: 'Platform 4.3',
    status: 'In Progress',
    description:
      'Turn on follower.fetch.last.tiered.offset.enable so a new or rebuilt follower starts fetching from the last tiered offset instead of copying the whole local log.\n' +
      'Cuts broker replacement time on tiered-storage clusters from hours to minutes.' +
      SOURCE('KAFKA-15433'),
    comment: 'Reopened: empty followers can fail to start with this on (see the bug). Holding the rollout until the upstream patch lands.',
  },
  {
    id: 'tieredbug',
    type: 'Bug',
    parent: 'epic',
    summary: "Empty follower fails to start when the KIP-1023 fetch start offset equals the leader's log start offset",
    priority: 'High',
    due: 8,
    version: 'Platform 4.3',
    status: 'In Progress',
    description:
      'With follower.fetch.last.tiered.offset.enable=true, an empty follower can pick a fetch start offset equal to the leader\'s log start offset. ' +
      'TierStateMachine.buildRemoteLogAuxState then looks up remote segment metadata for fetchStartOffset - 1, which may already be deleted; the follower fails with RemoteStorageException and stays out of the ISR.' +
      SOURCE('KAFKA-21190'),
  },
  {
    id: 'cordon',
    type: 'Story',
    parent: 'epic',
    summary: 'Cordon brokers and log directories during maintenance (KIP-1066)',
    priority: 'Medium',
    version: 'Platform 4.3',
    status: 'Done',
    description: 'Use broker cordoning so new partitions are not placed on a broker or log directory that is about to be drained for maintenance.' + SOURCE('KAFKA-19774'),
  },
  {
    id: 'oauth',
    type: 'Story',
    parent: 'epic',
    summary: 'Support private_key_jwt client assertion for OAuth clients (KIP-1258)',
    priority: 'Medium',
    due: 34,
    version: 'Platform 4.3',
    description:
      'Let customers authenticate Kafka clients with a signed JWT client assertion (private_key_jwt) instead of a shared client secret.\n' +
      'Console: upload public key per service account; rotate without downtime.' +
      SOURCE('KAFKA-18608'),
  },
];

function pages(keys) {
  return [
    {
      title: 'Platform 4.x — what customers get',
      body: `<h2>Why this upgrade</h2>
<p>Epic: ${keys.epic}. Our three largest customers run consumer groups with thousands of members; every rebalance pauses their checkout and fraud pipelines for up to a minute. Customers in three availability zones also pay for cross-zone traffic their producers do not need to send.</p>
<h2>What changes for customers</h2>
<ul><li>Lower cross-zone transfer charges: producers write to a partition leader in their own zone (${keys.rack}).</li>
<li>Faster rebalances for very large consumer groups (${keys.batching}).</li>
<li>Broker replacement in minutes on tiered-storage clusters (${keys.tiered}).</li>
<li>Maintenance without new partitions landing on a broker about to be drained (${keys.cordon}).</li>
<li>Key-based authentication for OAuth clients, no shared secrets (${keys.oauth}).</li></ul>`,
    },
    {
      title: 'Streaming glossary',
      body: `<ul>
<li><strong>Partition</strong> — one ordered slice of a topic; spreading a topic over partitions lets many machines share the work.</li>
<li><strong>Rack / availability zone</strong> — a separate data-centre building; sending data between zones is charged by the cloud provider.</li>
<li><strong>Consumer group and rebalance</strong> — a team of readers sharing a topic; a rebalance is the pause while work is re-divided when someone joins or leaves.</li>
<li><strong>Tiered storage</strong> — older data kept in cheap object storage instead of on the broker's own disks.</li>
<li><strong>Follower / ISR</strong> — a backup copy of a partition; the ISR is the set of copies that are fully caught up.</li>
<li><strong>Cordon</strong> — marking a machine so no new work is placed on it before maintenance.</li>
</ul>`,
    },
    {
      title: 'About this sample',
      body: `<p>Tidewater Streams is a fictional company. The ticket text is adapted from real Apache Kafka issues (KAFKA-19193, KAFKA-20209, KAFKA-15433, KAFKA-21190, KAFKA-19774, KAFKA-18608) under the Apache License 2.0, and the roadmap page follows the shape of Apache Kafka's public release plans. The slips it shows mirror ones that happened upstream. Apache Kafka is a trademark of the Apache Software Foundation, which has no connection to this sample.</p>`,
    },
  ];
}

/**
 * Written from the tickets as they are now, so most statements match Jira.
 * Three deliberately do not: rack-aware partitioning is promised for
 * Platform 4.3 (Jira: 4.4), assignment offload is said to have no blockers
 * (Jira: blocked by the soak test), and tiered-storage follower fetch is
 * called done (Jira: in progress). Decoys (the first promise, an advisory
 * board date, a cost goal) must not become claims.
 */
function statusPage(site, keys, t) {
  const link = (k) => `<a href="${site}/browse/${k}">${k}</a>`;
  const batching = t[keys.batching];
  const oauth = t[keys.oauth];
  return `<p><em>Sent to customers by their account managers at the start of each month. Last reviewed by Product.</em></p>
<h2>Coming in Platform 4.3</h2>
<table><tbody>
<tr><th>Feature</th><th>Ticket</th><th>What customers get</th><th>Status</th></tr>
<tr><td>Rack-aware partitioning</td><td>${link(keys.rack)}</td><td>Lower cross-zone transfer charges</td><td>Ships in Platform 4.3</td></tr>
<tr><td>Faster rebalances for large consumer groups</td><td>${link(keys.batching)}</td><td>Shorter pauses in high-volume pipelines</td><td>In progress, due ${humanDates(batching.dueDate || day(24))}. Nothing is blocking it.</td></tr>
<tr><td>Fast broker recovery on tiered storage</td><td>${link(keys.tiered)}</td><td>Broker replacement in minutes</td><td>Done</td></tr>
<tr><td>Maintenance cordoning</td><td>${link(keys.cordon)}</td><td>No new partitions on brokers about to be drained</td><td>Done</td></tr>
<tr><td>Key-based OAuth sign-in</td><td>${link(keys.oauth)}</td><td>No shared client secrets</td><td>Due in ${monthOf(oauth.dueDate)}</td></tr>
</tbody></table>
<h2>Background</h2>
<p>We first promised rack-aware partitioning for Platform 4.2, before upstream review added work.</p>
<p>The customer advisory board next meets on ${humanDates(day(16))}.</p>
<p>Goal for 2027: cut cross-zone traffic charges by 30% for customers in three zones.</p>`;
}

export const TWS = {
  id: 'tws',
  name: 'Tidewater Streams',
  projectKey: 'TWS',
  projectName: 'Tidewater Streams',
  spaceKey: 'TWS',
  spaceName: 'Tidewater Streams',
  stateKey: 'sample:tws:state',
  versions: [
    { name: 'Platform 4.3', offset: 28, description: 'Kafka 4.3 line on all managed clusters' },
    { name: 'Platform 4.4', offset: 70, description: 'Kafka 4.4 line on all managed clusters' },
  ],
  issues: ISSUES,
  blocks: [['soak', 'batching'], ['tieredbug', 'tiered']],
  pages,
  statusTitle: 'Tidewater — customer roadmap',
  statusIssues: ['rack', 'batching', 'tiered', 'cordon', 'oauth'],
  statusPage,
  lead: 'rack',
  pitch: 'A fictional managed-Kafka company: tickets adapted from real Apache Kafka issues, and a customer roadmap page whose promises have drifted from Jira the way they really did upstream.',
  pageName: 'customer roadmap',
};
