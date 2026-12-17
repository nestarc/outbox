import assert from 'node:assert/strict';
import { OutboxEmitter } from '@nestarc/outbox';
import { BenchmarkEvent, type Fixture, stats, round } from './runtime';

export async function producer(f: Fixture) {
  const { prisma, bytes, iterations, warmup } = f;
  const emitter = new OutboxEmitter({ prisma });
  let seq = 0;
  // Keep the original event-only controls separate from the order comparison.
  type Kind = 'order' | 'single' | 'raw' | 'emit' | 'loop' | 'bulk';
  async function time(kind: Kind) {
    const id = ++seq;
    const start = performance.now();
    await prisma.$transaction(async (tx) => {
      if (kind === 'order' || kind === 'single') {
        await tx.$executeRaw`INSERT INTO orders (id, amount) VALUES (${id}, 4200)`;
      }
      if (kind === 'order') return;
      if (kind === 'raw') {
        const event = new BenchmarkEvent(id, bytes);
        await tx.$executeRaw`INSERT INTO outbox_events (event_type, payload, max_retries)
          VALUES (${event.getEventType()}, ${JSON.stringify(event.toPayload())}::jsonb, ${5})`;
        return;
      }
      if (kind === 'single' || kind === 'emit') {
        await emitter.emit(tx, new BenchmarkEvent(id, bytes));
        return;
      }
      const events = Array.from(
        { length: 10 },
        () => new BenchmarkEvent(id, bytes),
      );
      if (kind === 'bulk') await emitter.emitMany(tx, events);
      else for (const event of events) await emitter.emit(tx, event);
    });
    return round(performance.now() - start);
  }
  async function compare(a: Kind, b: Kind, n: number) {
    const samples: number[][] = [];
    for (let i = -warmup; i < n; i++) {
      // Balance ordering effects within each pair, including the warmup.
      const pair =
        i % 2
          ? [await time(b), await time(a)].reverse()
          : [await time(a), await time(b)];
      if (i >= 0) samples.push(pair);
    }
    return {
      baselineMs: stats(samples.map((row) => row[0])),
      treatmentMs: stats(samples.map((row) => row[1])),
      pairedDeltaMs: stats(samples.map(([x, y]) => y - x)),
      samples,
    };
  }
  const single = await compare('order', 'single', iterations);
  const eventOnly = await compare('raw', 'emit', iterations);
  const batches = Math.min(iterations, 100);
  const ten = await compare('loop', 'bulk', batches);
  const counts = (
    await f.db.query(`
    SELECT (SELECT count(*)::int FROM orders) AS orders, count(*)::int AS events,
      count(*) FILTER (WHERE status <> 'PENDING')::int AS unexpected
    FROM outbox_events
  `)
  ).rows[0];
  assert.deepEqual(counts, {
    orders: 2 * (iterations + warmup),
    events: 3 * (iterations + warmup) + 20 * (batches + warmup),
    unexpected: 0,
  });
  return { single, eventOnly, ten, counts };
}
