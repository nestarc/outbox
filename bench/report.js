'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const file = process.argv[2] || 'bench/latest.json';
const { schemaVersion, completedAt, workload, environment, results } =
  JSON.parse(readFileSync(file, 'utf8'));
assert.equal(schemaVersion, 1);
assert.equal(results.length, workload.runs);
assert(results.length > 0);

// Summarize each run first so a faster run never gets extra weight.
function median(get, digits = 2) {
  const values = results.map(get);
  if (values.includes(null)) return 'n/a';
  assert(values.every(Number.isFinite), 'Missing or invalid metric');
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  const value = (values[mid] + values[Math.floor((values.length - 1) / 2)]) / 2;
  return Number(value.toFixed(digits));
}

function table(title, columns, rows) {
  const row = (cells) => console.log('| ' + cells.join(' | ') + ' |');
  console.log('\n## ' + title + '\n');
  row(columns);
  row(columns.map(() => '---'));
  rows.forEach(row);
}

console.log(workload.smoke ? '# Smoke test only' : '# Outbox benchmark');
console.log(
  `\nMeasured ${completedAt.slice(0, 10)} on ${environment.cpu} (${environment.platform} ${environment.arch}) with Node ${environment.node}, PostgreSQL ${environment.database.postgres} and ${workload.bytes} B per event.`,
);
console.log(
  `Times are in ms. Summary values are medians of ${results.length} run${results.length === 1 ? '' : 's'}, including per-run percentiles. Missing counters show as n/a.`,
);
if (path.dirname(path.resolve(file)) === path.join(__dirname, 'results')) {
  console.log(
    '\n[Workload and limitations](../README.md) · [Raw measurements](' +
      encodeURIComponent(path.basename(file)) +
      ')',
  );
}

table(
  'Transaction duration',
  [
    'Comparison',
    'Pairs/run',
    'Before p50',
    'After p50',
    'Paired change p50',
    'Before p95',
    'After p95',
  ],
  [
    ['single', 'Order → order + emit'],
    ['eventOnly', 'Raw event → emit'],
    ['ten', '10 emits → emitMany(10)'],
  ].map(([key, label]) => [
    label,
    results[0].producer[key].samples.length,
    ...['baselineMs', 'treatmentMs', 'pairedDeltaMs'].map((name) =>
      median((r) => r.producer[key][name].p50, 3),
    ),
    median((r) => r.producer[key].baselineMs.p95, 3),
    median((r) => r.producer[key].treatmentMs.p95, 3),
  ]),
);

table(
  'Commit acknowledgement to local delivery',
  [
    'Mode',
    'Events/run',
    'Entry p50',
    'Entry p95',
    'Entry p99',
    'SENT p95',
    'Max SENT lag',
    'Write p95',
    'Polls',
  ],
  ['manual', 'manualBatch', 'default', 'short', 'notify', 'burst'].map(
    (key) => [
      key,
      results[0][key].count,
      ...['p50', 'p95', 'p99'].map((p) =>
        median((r) => r[key].ackToEntryMs[p]),
      ),
      median((r) => r[key].ackToSentMs.p95),
      median((r) => r[key].ackToSentMs.max),
      results[0][key].writeMs ? median((r) => r[key].writeMs.p95) : '—',
      median((r) => r[key].polls.length),
    ],
  ),
);
console.log(
  `\nManual poll to handler p50 ${median((r) => r.manual.pollToEntryMs.p50)} ms. One manual poll of ${results[0].manualBatch.count} rows took ${median((r) => r.manualBatch.manualBatchMs)} ms.`,
);

table(
  `One worker for ${workload.durationMs / 1000} s, ${workload.delayMs} ms simulated publish`,
  [
    'Target/s',
    'Committed/s',
    'SENT/s',
    'Backlog',
    'Oldest',
    'Drain',
    'SENT p95 incl. drain',
  ],
  workload.rates.map((rate) => [
    rate,
    ...['committedPerSec', 'sentPerSec', 'backlog', 'oldestMs', 'drainMs'].map(
      (key) => median((r) => r['load' + rate][key]),
    ),
    median((r) => r['load' + rate].commitToSentMs.p95),
  ]),
);

// Keep each run intact here. Independently aggregated counts need not add up.
table(
  'Admission and delivery counts per run',
  [
    'Target/s',
    'Run',
    'Planned',
    'Missed',
    'Shed',
    'In flight',
    'Committed',
    'SENT at cutoff',
    'Backlog',
    'Final SENT',
  ],
  workload.rates.flatMap((rate) =>
    results.map((run, index) => {
      const r = run['load' + rate];
      return [
        rate,
        index + 1,
        r.planned,
        r.missedSlots,
        r.shed,
        r.producerInFlight,
        r.committed,
        r.sent,
        r.backlog,
        r.finalSent,
      ];
    }),
  ),
);

table(
  'Workers sharing one process and Prisma pool',
  ['Workers', 'Prefilled', 'Elapsed', 'SENT/s', 'Duplicates', 'Failures'],
  [1, 2, 4].map((n) => [
    n,
    ...['prefilled', 'elapsedMs', 'sentPerSec', 'duplicates', 'failures'].map(
      (key) => median((r) => r['workers' + n][key]),
    ),
  ]),
);

table(
  'Failure injection',
  [
    'Fault',
    'Attempts',
    'Status',
    'First attempt to terminal state',
    'Exit to SENT',
    'Expiry to replay',
    'Receipts',
  ],
  ['transient', 'permanent', 'crash'].map((key) => [
    key,
    median((r) => r.failures[key].attempts),
    results[0].failures[key].status,
    ...(key === 'crash'
      ? [
          '—',
          median((r) => r.failures.crash.exitToSentMs),
          median((r) => r.failures.crash.expiryToReplayMs),
          median((r) => r.failures.crash.receipts),
        ]
      : [
          median((r) => r.failures[key].firstAttemptToTerminalMs),
          '—',
          '—',
          '—',
        ]),
  ]),
);

table(
  `PostgreSQL cost for ${results[0].resources.ordersPerArm} orders per case`,
  [
    'Case',
    'WAL B/order',
    'CPU ms',
    'Block read B',
    'Block write B',
    'Sessions before',
    'Sessions after',
  ],
  ['ordersOnly', 'writeAndDeliver'].map((key) => [
    key,
    ...[
      'walBytesPerOrder',
      'cpuMs',
      'blockReadBytes',
      'blockWriteBytes',
      'sessionsBefore',
      'sessionsAfter',
    ].map((name) => median((r) => r.resources[key][name])),
  ]),
);

table(
  'Allocated outbox storage',
  ['Stage', 'Rows', 'Table B', 'Indexes B', 'Total B'],
  ['retainedBefore', 'retainedAfter'].map((key) => [
    key,
    ...['rows', 'tableBytes', 'indexBytes'].map((name) =>
      median((r) => r.resources[key][name]),
    ),
    median((r) => r.resources[key].tableBytes + r.resources[key].indexBytes),
  ]),
);
