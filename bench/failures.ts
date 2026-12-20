import { strict as assert } from 'node:assert';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { Test } from '@nestjs/testing';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  OutboxModule,
  type OutboxHooks,
  type OutboxPublisher,
} from '@nestarc/outbox';
import { PrismaClient } from '../tests/e2e/generated/client';
import { assertBenchUrl } from './guard';
import { round, waitFor, type Fixture } from './runtime';

const config = {
  pollMs: 25,
  leaseMs: 400,
  heartbeatMs: 100,
  retryDelayMs: 100,
  maxAttempts: 3,
};
const crashCode = 42;

function worker(
  prisma: PrismaClient,
  publish: OutboxPublisher['publish'],
  hooks?: OutboxHooks,
) {
  class Publisher implements OutboxPublisher {
    publish = publish;
  }
  return Test.createTestingModule({
    imports: [
      OutboxModule.forRoot({
        prisma,
        transport: Publisher,
        delivery: { mode: 'publisher' },
        polling: { interval: config.pollMs },
        lease: {
          duration: config.leaseMs,
          heartbeatInterval: config.heartbeatMs,
        },
        retry: {
          backoff: 'fixed',
          initialDelay: config.retryDelayMs,
          maxRetries: config.maxAttempts,
        },
        hooks,
      }),
    ],
  }).compile();
}

// Exit after the receiver commits, before Outbox can mark the event SENT.
// The parent must observe the receipt and an outstanding claim on the same ID.
if (require.main === module && process.send) {
  process.once('message', async (url: string) => {
    assertBenchUrl(url);
    const prisma = new PrismaClient({
      adapter: new PrismaPg({
        connectionString: url,
        connectionTimeoutMillis: 5000,
      }),
    });
    const app = await worker(prisma, async ({ id }) => {
      await prisma.$executeRaw`INSERT INTO bench_receipts (event_id) VALUES (${id}::uuid)`;
      process.exit(crashCode);
    });
    await app.init();
  });
}

export async function failures({ db, prisma, url }: Fixture) {
  assertBenchUrl(url);
  await db.query('CREATE TABLE bench_receipts (event_id uuid PRIMARY KEY)');
  await db.query(
    `INSERT INTO outbox_events (event_type, payload, max_retries)
     VALUES ('crash', '{}', $1)`,
    [config.maxAttempts],
  );
  const child = fork(__filename, {
    execArgv: ['-r', 'ts-node/register/transpile-only'],
    timeout: 15_000,
    killSignal: 'SIGKILL',
  });
  child.send(url);
  const [code, signal] = await once(child, 'exit');
  const exit = performance.now();
  assert.equal(code, crashCode, `Crash worker exited with ${code ?? signal}`);
  const claim = await db.query<{ expiry: string }>(
    `SELECT lease_expires_at::text AS expiry FROM outbox_events
     JOIN bench_receipts ON event_id = id
     WHERE status = 'PROCESSING' AND claim_token IS NOT NULL AND retry_count = 0`,
  );
  assert.equal(claim.rowCount, 1);

  await db.query(
    `INSERT INTO outbox_events (event_type, payload, max_retries)
     VALUES ('transient', '{}', $1), ('permanent', '{}', $1)`,
    [config.maxAttempts],
  );
  const attempts = new Map<string, number[]>();
  const terminal = new Map<string, number>();
  const finish = ({ eventType }: { eventType: string }) => {
    terminal.set(eventType, performance.now());
  };
  let expiryToReplayMs = -1;
  let replaysSuppressed = 0;
  const app = await worker(
    prisma,
    async ({ id, eventType, retryCount }) => {
      const times = attempts.get(eventType) ?? [];
      times.push(performance.now());
      attempts.set(eventType, times);
      if (
        eventType === 'permanent' ||
        (eventType === 'transient' && !retryCount)
      )
        throw new Error(eventType);
      if (eventType === 'crash') {
        // Compare expiry and replay on the same PostgreSQL clock.
        const replay = await db.query<{ elapsed: number; writes: number }>(
          `WITH effect AS (
             INSERT INTO bench_receipts (event_id) VALUES ($1)
             ON CONFLICT DO NOTHING RETURNING event_id
           )
           SELECT EXTRACT(epoch FROM clock_timestamp() - $2::timestamptz)::float8 * 1000 AS elapsed,
                  count(*)::int AS writes FROM effect`,
          [id, claim.rows[0].expiry],
        );
        expiryToReplayMs = replay.rows[0].elapsed;
        if (!replay.rows[0].writes) replaysSuppressed++;
      }
    },
    { onDispatchSuccess: finish, onDeadLetter: finish },
  );
  try {
    await app.init();
    await waitFor(() => terminal.size === 3, 10_000);
  } finally {
    await app.close();
  }
  const final = await db.query<{
    event_type: string;
    status: string;
    retry_count: number;
    receipts: number;
  }>(
    `SELECT event_type, status, retry_count,
            (SELECT count(*)::int FROM bench_receipts WHERE event_id = id) AS receipts
     FROM outbox_events
     WHERE ((status = 'SENT' AND processed_at IS NOT NULL)
         OR (status = 'FAILED' AND last_error = 'permanent'))
       AND claim_token IS NULL AND lease_expires_at IS NULL AND next_attempt_at IS NULL
     ORDER BY event_type`,
  );
  assert.deepEqual(final.rows, [
    { event_type: 'crash', status: 'SENT', retry_count: 0, receipts: 1 },
    {
      event_type: 'permanent',
      status: 'FAILED',
      retry_count: config.maxAttempts,
      receipts: 0,
    },
    { event_type: 'transient', status: 'SENT', retry_count: 1, receipts: 0 },
  ]);
  const replays = attempts.get('crash')!.length;
  assert.equal(replays, 1);
  assert.equal(replaysSuppressed, 1);
  assert(expiryToReplayMs >= 0);
  const retryResult = (eventType: string, count: number) => {
    const times = attempts.get(eventType)!;
    assert.equal(times.length, count);
    const row = final.rows.find((r) => r.event_type === eventType)!;
    return {
      attempts: times.length,
      retryCount: row.retry_count,
      status: row.status,
      firstAttemptToTerminalMs: round(terminal.get(eventType)! - times[0]),
      retryGapsMs: times.slice(1).map((time, i) => round(time - times[i])),
    };
  };
  return {
    config,
    transient: retryResult('transient', 2),
    permanent: retryResult('permanent', config.maxAttempts),
    crash: {
      attempts: 1 + replays,
      retryCount: final.rows[0].retry_count,
      status: final.rows[0].status,
      exitToSentMs: round(terminal.get('crash')! - exit),
      expiryToReplayMs: round(expiryToReplayMs),
      receipts: final.rows[0].receipts,
      replaysSuppressed,
    },
  };
}
