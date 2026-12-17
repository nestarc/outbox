import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { Test } from '@nestjs/testing';
import {
  OnOutboxEvent,
  OutboxEmitter,
  OutboxModule,
  OutboxPoller,
  type OutboxHandlerContext,
} from '@nestarc/outbox';
import { BenchmarkEvent, type Fixture, round, stats, waitFor } from './runtime';

type Mode = 'manual' | 'manualBatch' | 'default' | 'short' | 'notify' | 'burst';
const now = () => performance.now();

export async function delivery(f: Fixture, mode: Mode) {
  const batchSize = f.smoke ? 10 : 100;
  const manual = mode === 'manual' || mode === 'manualBatch';
  const burst = mode === 'burst' || mode === 'manualBatch';
  const count =
    mode === 'manualBatch'
      ? batchSize
      : burst
        ? f.smoke
          ? 25
          : 250
        : f.smoke
          ? 8
          : 100;
  let manualBatchMs: number | undefined;
  const interval = manual
    ? 60000
    : mode === 'short'
      ? f.smoke
        ? 25
        : 250
      : f.smoke
        ? 100
        : 5000;
  const spacingMs = f.smoke ? 30 : 100;
  const acks: number[] = [],
    begins: number[] = [],
    triggers: number[] = [];
  const calls = new Map<number, { enter: number; uuid: string }>();
  const sent = new Map<string, number>();
  const polls: Array<{ start: number; count: number; last?: number }> = [];
  let attempts = 0,
    completions = 0;
  class Listener {
    @OnOutboxEvent(BenchmarkEvent)
    async handle(payload: { id: number }, ctx: OutboxHandlerContext) {
      const enter = now();
      calls.set(payload.id, { enter, uuid: ctx.eventId });
      attempts++;
    }
  }
  const app = await Test.createTestingModule({
    imports: [
      OutboxModule.forRoot({
        prisma: f.prisma,
        // Leave the package defaults untouched in the full default and burst runs.
        polling:
          f.smoke || manual || mode === 'short'
            ? { interval, batchSize }
            : undefined,
        wakeup:
          mode === 'notify'
            ? { enabled: true, connectionString: f.url }
            : undefined,
        hooks: {
          onPollStart() {
            polls.push({ start: now(), count: 0 });
          },
          onDispatchSuccess({ eventId }) {
            const time = now();
            sent.set(eventId, time);
            completions++;
            const poll = polls.at(-1)!;
            poll.last = time;
            poll.count++;
          },
        },
      }),
    ],
    providers: [Listener],
  }).compile();
  try {
    await app.init();
    if (mode === 'notify') {
      // The default listener degrades to polling if pg is unavailable.
      const listener = await f.db.query(
        "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND state='idle' AND query LIKE 'LISTEN %'",
      );
      assert.equal(
        listener.rowCount,
        1,
        'Expected an active LISTEN connection',
      );
    }
    const emitter = app.get(OutboxEmitter),
      poller = app.get(OutboxPoller);
    const start = now();
    if (burst) {
      const events = Array.from(
        { length: count },
        (_, i) => new BenchmarkEvent(i, f.bytes),
      );
      await f.prisma.$transaction((tx) => emitter.emitMany(tx, events));
      const ack = now();
      for (let i = 0; i < count; i++) acks.push(ack);
      if (manual) {
        const t = now();
        await poller.poll();
        manualBatchMs = round(now() - t);
        assert.equal(sent.size, batchSize);
      }
    } else {
      for (let i = 0; i < count; i++) {
        if (mode !== 'manual') {
          // Same deterministic, staggered arrivals in all automatic modes.
          const due = start + spacingMs * (i + (((i * 37) % 100) + 0.5) / 100);
          await sleep(Math.max(0, due - now()));
        }
        begins.push(now());
        await f.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`INSERT INTO orders (id, amount) VALUES (${i},4200)`;
          await emitter.emit(tx, new BenchmarkEvent(i, f.bytes));
        });
        acks.push(now());
        if (mode === 'manual') {
          triggers.push(now());
          await poller.poll();
        }
      }
    }
    await waitFor(() => sent.size === count, f.smoke ? 10000 : 35000);
    await poller.stop();
    const rows = (
      await f.db.query<{
        id: string;
        seq: number;
        status: string;
        retry_count: number;
      }>(
        "SELECT id,(payload->>'id')::int AS seq,status,retry_count FROM outbox_events ORDER BY seq",
      )
    ).rows;
    assert.equal(rows.length, count);
    assert.equal(attempts, count);
    assert.equal(completions, count);
    const samples = rows.map(({ id, seq, status, retry_count }, i) => {
      const call = calls.get(seq),
        done = sent.get(id);
      assert(
        seq === i &&
          call?.uuid === id &&
          done !== undefined &&
          done >= call.enter,
      );
      assert(status === 'SENT' && retry_count === 0);
      return [
        round(acks[i] - start),
        round(call.enter - acks[i]),
        round(done - acks[i]),
      ];
    });
    return {
      interval,
      batchSize,
      count,
      ackToEntryMs: stats(samples.map((s) => s[1])),
      ackToSentMs: stats(samples.map((s) => s[2])),
      entriesBeforeAck: samples.filter((s) => s[1] < 0).length,
      manualBatchMs,
      ...(burst ? {} : { writeMs: stats(acks.map((t, i) => t - begins[i])) }),
      ...(mode === 'manual'
        ? {
            pollToEntryMs: stats(
              triggers.map((t, i) => calls.get(i)!.enter - t),
            ),
          }
        : burst
          ? {}
          : { spacingMs }),
      polls: polls.map((p) => [
        round(p.start - start),
        p.count,
        p.last ? round(p.last - p.start) : null,
      ]),
      samples,
    };
  } finally {
    await app.close();
  }
}
