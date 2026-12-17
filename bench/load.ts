import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  OutboxEmitter,
  OutboxModule,
  type OutboxPublisher,
  type OutboxRecord,
} from '@nestarc/outbox';
import { BenchmarkEvent, type Fixture, round, stats, waitFor } from './runtime';

const polling = { interval: 25, batchSize: 100 };
const producerLimit = 4;
const now = () => performance.now();

// Independent Nest applications share one event loop and Prisma pool. The
// publisher simulates an acknowledgement delay, with no external broker.
async function runWorkers(
  f: Fixture,
  workers: number,
  feed: () => Promise<number>,
) {
  const apps: TestingModule[] = [];
  const published = new Set<string>();
  const completed = new Map<string, number>();
  const sentByWorker = Array<number>(workers).fill(0);
  let firstPoll = Infinity;
  let attempts = 0;
  let expected = 0;
  class Publisher implements OutboxPublisher {
    async publish(record: OutboxRecord) {
      attempts++;
      published.add(record.id);
      await sleep(f.delayMs);
    }
  }

  try {
    for (let i = 0; i < workers; i++) {
      const module = OutboxModule.forRoot({
        prisma: f.prisma,
        polling,
        delivery: { mode: 'publisher' },
        transport: Publisher,
        hooks: {
          onPollStart() {
            firstPoll = Math.min(firstPoll, now());
          },
          onDispatchSuccess({ eventId }) {
            completed.set(eventId, now());
            sentByWorker[i]++;
          },
        },
      });
      apps.push(
        await Test.createTestingModule({ imports: [module] }).compile(),
      );
    }
    await Promise.all(apps.map((app) => app.init()));
    expected = await feed();
    assert(expected > 0, 'No workload admitted');
    await waitFor(() => completed.size === expected, f.smoke ? 10_000 : 60_000);
  } finally {
    await Promise.all(apps.map((app) => app.close()));
  }

  // Reconcile successes with durable rows by UUID before using the payload ID
  // to join to the producer clock. The hook follows the fenced SENT update.
  const { rows } = await f.db.query<{
    id: string;
    seq: number;
    status: string;
    retry_count: number;
  }>(
    `SELECT id, (payload->>'id')::int AS seq, status, retry_count FROM outbox_events`,
  );
  const sentAt = new Map<number, number>();
  assert.equal(rows.length, expected);
  for (const row of rows) {
    const done = completed.get(row.id);
    assert(done !== undefined && published.has(row.id), 'Unmatched delivery');
    sentAt.set(row.seq, done);
  }
  const failures = rows.filter((r) => r.status !== 'SENT').length;
  const retries = rows.reduce((sum, r) => sum + r.retry_count, 0);
  const duplicates = attempts - published.size;
  assert.deepEqual(
    { failures, retries, duplicates },
    { failures: 0, retries: 0, duplicates: 0 },
  );
  assert.equal(sentAt.size, rows.length);
  assert.equal(sentAt.size, attempts);
  assert.equal(
    sentAt.size,
    sentByWorker.reduce((a, b) => a + b, 0),
  );
  return {
    sentAt,
    firstPoll,
    counters: {
      workers,
      polling,
      publisherDelayMs: f.delayMs,
      sentByWorker,
      attempts,
      duplicates,
      retries,
      failures,
      finalSent: sentAt.size,
    },
  };
}

export async function sustained(f: Fixture, rate: number) {
  const emitter = new OutboxEmitter({ prisma: f.prisma });
  const planned = Math.max(1, Math.round((rate * f.durationMs) / 1000));
  const commits = new Map<number, number>();
  let start = 0,
    active = 0,
    offered = 0;
  const { sentAt, counters } = await runWorkers(f, 1, async () => {
    start = now();
    // Absolute slots prevent a slow write from pacing subsequent arrivals.
    // Count missed slots and saturation explicitly instead of queuing writes.
    const writes = Array.from({ length: planned }, async (_, id) => {
      const due = start + ((id + 0.5) * f.durationMs) / planned;
      await sleep(Math.max(0, due - now()));
      if (now() >= start + f.durationMs) return;
      offered++;
      if (active >= producerLimit) return;
      active++;
      try {
        await f.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`INSERT INTO orders (id, amount) VALUES (${id}, 4200)`;
          await emitter.emit(tx, new BenchmarkEvent(id, f.bytes));
        });
        commits.set(id, now());
      } finally {
        active--;
      }
    });
    const results = await Promise.allSettled(writes);
    const error = results.find((r) => r.status === 'rejected');
    if (error) throw error.reason;
    return commits.size;
  });
  const events = [...commits].map(([id, ack]) => {
    const sent = sentAt.get(id);
    assert(sent !== undefined);
    return { ack, sent };
  });
  const snapshot = (ms: number) => {
    const at = start + ms;
    const committed = events.filter((e) => e.ack <= at);
    const open = committed.filter((e) => e.sent > at);
    return {
      ms,
      committed: committed.length,
      sent: events.filter((e) => e.sent <= at).length,
      backlog: open.length,
      oldestMs: round(Math.max(0, ...open.map((e) => at - e.ack))),
    };
  };
  const series = [];
  const step = f.smoke ? f.durationMs / 2 : 1000;
  for (let ms = step; ms < f.durationMs; ms += step) series.push(snapshot(ms));
  const end = snapshot(f.durationMs);
  const perSec = (n: number) => round((n * 1000) / f.durationMs);
  return {
    ...counters,
    targetRate: rate,
    durationMs: f.durationMs,
    planned,
    offered,
    missedSlots: planned - offered,
    producerLimit,
    shed: offered - commits.size,
    producerInFlight: commits.size - end.committed,
    committed: end.committed,
    sent: end.sent,
    backlog: end.backlog,
    oldestMs: end.oldestMs,
    offeredPerSec: perSec(offered),
    committedPerSec: perSec(end.committed),
    sentPerSec: perSec(end.sent),
    drainMs: round(
      Math.max(0, Math.max(...sentAt.values()) - start - f.durationMs),
    ),
    commitToSentMs: stats(events.map((e) => e.sent - e.ack)),
    series: [...series, end],
  };
}

export async function scaling(f: Fixture, workers: number) {
  const count = f.smoke ? 40 : 500;
  const emitter = new OutboxEmitter({ prisma: f.prisma });
  const events = Array.from(
    { length: count },
    (_, i) => new BenchmarkEvent(i, f.bytes),
  );
  await f.prisma.$transaction((tx) => emitter.emitMany(tx, events));
  const { sentAt, firstPoll, counters } = await runWorkers(
    f,
    workers,
    async () => count,
  );
  const elapsed = Math.max(...sentAt.values()) - firstPoll;
  assert(elapsed > 0 && sentAt.size === count);
  return {
    ...counters,
    prefilled: count,
    elapsedMs: round(elapsed),
    sentPerSec: round((sentAt.size * 1000) / elapsed),
  };
}
