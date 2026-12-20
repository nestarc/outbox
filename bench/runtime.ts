import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../tests/e2e/generated/client';
import { OutboxEvent } from '@nestarc/outbox';
import { assertBenchUrl, benchUrl, type Settings } from './guard';

export type Fixture = Settings & {
  prisma: PrismaClient;
  db: Client;
  url: string;
  container: string;
};

export async function isolated<T>(
  config: Settings,
  measure: (f: Fixture) => Promise<T>,
): Promise<T> {
  const schema = 'probe_' + randomBytes(12).toString('hex');
  const url = benchUrl(schema);
  assertBenchUrl(url);
  const db = new Client({
    connectionString: url,
    connectionTimeoutMillis: 5000,
  });
  const prisma = new PrismaClient({
    adapter: new PrismaPg({
      connectionString: url,
      connectionTimeoutMillis: 5000,
    }),
  });
  try {
    await db.connect();
    const info = (
      await db.query('SELECT current_database() AS db, current_user AS role')
    ).rows[0];
    assert(
      info.db === 'outbox_bench_' + process.env.BENCH_TOKEN &&
        info.role === 'bench',
    );
    await db.query('CREATE SCHEMA ' + schema);
    assert.equal(
      (await db.query('SELECT current_schema() AS name')).rows[0].name,
      schema,
    );
    const [check] = await prisma.$queryRaw<
      { name: string }[]
    >`SELECT current_schema() AS name`;
    assert.equal(check.name, schema);
    // pg can run the complete asset, preserving comments and SQL blocks.
    await db.query(
      readFileSync(
        require.resolve('@nestarc/outbox/src/sql/create-outbox-table.sql'),
        'utf8',
      ),
    );
    await db.query(
      'CREATE TABLE orders (id integer PRIMARY KEY, amount integer NOT NULL)',
    );
    return await measure({
      ...config,
      db,
      prisma,
      url,
      container: 'outbox-bench-' + process.env.BENCH_TOKEN,
    });
  } finally {
    await Promise.all([db.end(), prisma.$disconnect()]);
  }
}

export class BenchmarkEvent extends OutboxEvent {
  static readonly eventType = 'order.created';
  readonly body: string;
  constructor(
    public readonly id: number,
    bytes: number,
  ) {
    super();
    this.body = 'x'.repeat(
      bytes - Buffer.byteLength(JSON.stringify({ id, body: '' })),
    );
  }
}

export const round = (n: number) => Number(n.toFixed(3));
export function stats(values: number[]) {
  assert(
    values.length && values.every(Number.isFinite),
    'Missing or non-finite timing sample',
  );
  const sorted = [...values].sort((a, b) => a - b);
  const q = (p: number) => round(sorted[Math.ceil(sorted.length * p) - 1]);
  return {
    n: sorted.length,
    avg: round(sorted.reduce((a, b) => a + b, 0) / sorted.length),
    p50: q(0.5),
    p95: q(0.95),
    p99: q(0.99),
    max: q(1),
  };
}
export async function waitFor(predicate: () => boolean, timeoutMs: number) {
  const limit = performance.now() + timeoutMs;
  while (!predicate()) {
    if (performance.now() >= limit)
      throw new Error('Benchmark deadline exceeded (' + timeoutMs + 'ms)');
    await sleep(10);
  }
}
