import { Test } from '@nestjs/testing';
import {
  OnOutboxEvent,
  OutboxEmitter,
  OutboxModule,
  OutboxPoller,
} from '@nestarc/outbox';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { BenchmarkEvent, type Fixture, round } from './runtime';

// These counters include the entire disposable PostgreSQL container. Missing
// counters (e.g. on a host without cgroup v2) must never look like zero cost.
function counters(container: string) {
  const { stdout } = spawnSync(
    'docker',
    [
      'exec',
      container,
      'cat',
      '/sys/fs/cgroup/cpu.stat',
      '/sys/fs/cgroup/io.stat',
    ],
    { encoding: 'utf8', timeout: 5000 },
  );
  const total = (pattern: RegExp) => {
    const values = Array.from((stdout ?? '').matchAll(pattern), (m) =>
      Number(m[1]),
    );
    return values.length ? values.reduce((a, b) => a + b) : null;
  };
  return {
    cpuUs: total(/^usage_usec (\d+)/gm),
    read: total(/\brbytes=(\d+)/g),
    written: total(/\bwbytes=(\d+)/g),
  };
}

async function snapshot({ db, container }: Fixture) {
  const {
    rows: [row],
  } = await db.query<{ wal: number; sessions: number }>(`
    SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(), '0/0')::float8 AS wal,
           count(*)::int AS sessions
    FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid()
      AND backend_type = 'client backend'
  `);
  return { ...row, ...counters(container) };
}

async function storage({ db }: Fixture) {
  const {
    rows: [row],
  } = await db.query<{
    rows: number;
    hotRows: number;
    tableBytes: number;
    indexBytes: number;
  }>(`
    SELECT count(*)::int AS rows,
           count(*) FILTER (WHERE tenant_id = 'hot')::int AS "hotRows",
           pg_table_size('outbox_events')::float8 AS "tableBytes",
           pg_indexes_size('outbox_events')::float8 AS "indexBytes"
    FROM outbox_events
  `);
  return row;
}

async function measure(f: Fixture, count: number, work: () => Promise<void>) {
  const start = await snapshot(f);
  const began = performance.now();
  await work();
  const elapsedMs = performance.now() - began;
  const end = await snapshot(f);
  const delta = (a: number | null, b: number | null) =>
    a === null || b === null || b < a ? null : b - a;
  const cpuUs = delta(start.cpuUs, end.cpuUs);
  const walBytes = end.wal - start.wal;
  return {
    elapsedMs: round(elapsedMs),
    walBytes,
    walBytesPerOrder: round(walBytes / count),
    cpuMs: cpuUs === null ? null : cpuUs / 1000,
    blockReadBytes: delta(start.read, end.read),
    blockWriteBytes: delta(start.written, end.written),
    sessionsBefore: start.sessions,
    sessionsAfter: end.sessions,
  };
}

export async function resources(f: Fixture) {
  const { prisma, db, bytes } = f;
  const count = Math.min(f.iterations, 300);
  const history = Math.min(
    f.smoke ? 100 : 5000,
    Math.floor((16 * 1024 * 1024) / bytes),
  );
  // Build equal fresh order tables and a retained history outside both windows.
  await db.query('CREATE TABLE control_orders (LIKE orders INCLUDING ALL)');
  await db.query(
    `
    INSERT INTO outbox_events (event_type, payload, status, tenant_id, created_at, processed_at)
    SELECT 'retained', jsonb_set($2::jsonb, '{id}', to_jsonb(-i)), 'SENT',
           CASE WHEN i % 5 = 0 THEN 'tenant-' || ((i / 5) % 64) ELSE 'hot' END,
           now() - interval '7 days', now() - interval '7 days'
    FROM generate_series(1, $1::int) i
  `,
    [history, JSON.stringify(new BenchmarkEvent(0, bytes).toPayload())],
  );
  await db.query('ANALYZE outbox_events');
  const retainedBefore = await storage(f);
  assert.equal(retainedBefore.rows, history);

  const delivered: number[] = [];
  class Listener {
    @OnOutboxEvent(BenchmarkEvent)
    async handle(payload: { id: number }) {
      delivered.push(payload.id);
    }
  }
  const app = await Test.createTestingModule({
    imports: [
      OutboxModule.forRoot({
        prisma,
        polling: { interval: 60_000, batchSize: 100 },
      }),
    ],
    providers: [Listener],
  }).compile();
  try {
    await app.init();
    const emitter = app.get(OutboxEmitter);
    const poller = app.get(OutboxPoller);
    const ids = Array.from({ length: count }, (_, i) => i + 1);
    const ordersOnly = await measure(f, count, async () => {
      for (const id of ids) {
        await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`INSERT INTO control_orders (id, amount) VALUES (${id}, 4200)`;
        });
      }
    });
    const writeAndDeliver = await measure(f, count, async () => {
      for (const id of ids) {
        await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`INSERT INTO orders (id, amount) VALUES (${id}, 4200)`;
          await emitter.emit(tx, new BenchmarkEvent(id, bytes), {
            tenantId: id % 5 ? 'hot' : 'tenant-' + ((id / 5) % 64),
          });
        });
      }
      // Isolate the cost of completing the same number of writes from
      // scheduler wait time. This window does not measure sustained capacity.
      for (let i = 0; i < count; i += 100) await poller.poll();
    });
    const retainedAfter = await storage(f);
    const {
      rows: [check],
    } = await db.query(`
      SELECT (SELECT count(*)::int FROM control_orders) AS baseline,
             (SELECT count(*)::int FROM orders) AS orders,
             count(*)::int AS sent
      FROM outbox_events WHERE status = 'SENT' AND retry_count = 0
    `);
    assert.deepEqual(check, {
      baseline: count,
      orders: count,
      sent: history + count,
    });
    assert.equal(retainedAfter.rows, history + count);
    assert.equal(
      retainedAfter.hotRows - retainedBefore.hotRows,
      count - Math.floor(count / 5),
    );
    assert.deepEqual(
      delivered.sort((a, b) => a - b),
      ids,
    );
    return {
      ordersPerArm: count,
      ordersOnly,
      writeAndDeliver,
      retainedBefore,
      retainedAfter,
    };
  } finally {
    await app.close();
  }
}
