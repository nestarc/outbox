import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import type { OutboxRetryTransaction } from '../../src/interfaces/outbox-admin.interface';
import type { PrismaTransactionClient } from '../../src/interfaces/prisma-transaction-client.interface';
import { OutboxTenantAdminService } from '../../src/outbox.admin.service';
import { OutboxPoller } from '../../src/outbox.poller';

interface PrismaClient extends PrismaTransactionClient {
  $transaction<T>(work: (tx: OutboxRetryTransaction) => Promise<T>): Promise<T>;
}

function migration(direction: 'enable' | 'disable'): string {
  return readFileSync(
    join(__dirname, '../../src/sql', direction + '-failure-tokens.sql'),
    'utf8',
  );
}

export function registerConditionalRetry(
  getPrisma: () => PrismaClient,
  getConnectionString: () => string,
): void {
  it('tracks repeated failures across mixed workers and conditionally queues one reviewed attempt', async () => {
    const prisma = getPrisma();
    const admin = new OutboxTenantAdminService({ prisma });
    const tenant = admin.forTenant('tenant-a');
    const other = admin.forTenant('tenant-b');
    const client = new Client({ connectionString: getConnectionString() });
    const poller = new OutboxPoller(
      { prisma, delivery: { mode: 'publisher' }, polling: { enabled: false } },
      { publish: jest.fn().mockRejectedValue(new Error('unavailable')) },
      { getHandlers: jest.fn() } as any,
      { addInterval: jest.fn(), deleteInterval: jest.fn() } as any,
    );

    await client.connect();
    let installed = false;
    try {
      const {
        rows: [{ id }],
      } = await client.query<{ id: string }>(`
        INSERT INTO outbox_events (tenant_id, event_type, payload, status, max_retries)
        VALUES ('tenant-a', 'order.created', '{"orderId":"abc"}', 'FAILED', 1)
        RETURNING id
      `);
      const read = () => prisma.$transaction((tx) => tenant.getFailure(tx, id));
      const retry = (token: string) =>
        prisma.$transaction((tx) => tenant.retryIfUnchanged(tx, id, token));
      const conflict = { outcome: 'conflict' };
      const applied = { outcome: 'applied' };

      await expect(read()).resolves.toBeNull();
      await expect(retry(id)).resolves.toEqual(conflict);
      await client.query(migration('enable'));
      installed = true;
      await client.query('UPDATE outbox_events SET updated_at = now()');
      await expect(read()).resolves.toBeNull();
      await expect(retry(id)).resolves.toEqual(conflict);

      // A pre-migration failure still supports a trusted operator's legacy retry.
      await expect(tenant.retry(id)).resolves.toEqual(applied);
      await poller.poll();
      const first = await read();
      expect(first).toMatchObject({
        id,
        tenantId: 'tenant-a',
        status: 'FAILED',
        retryCount: 1,
        eventType: 'order.created',
        payload: { orderId: 'abc' },
        failureToken: expect.any(String),
      });
      const token = first!.failureToken;
      await expect(
        prisma.$transaction((tx) => other.getFailure(tx, id)),
      ).resolves.toBeNull();
      await expect(
        prisma.$transaction((tx) => other.retryIfUnchanged(tx, id, token)),
      ).resolves.toEqual(conflict);

      await client.query('BEGIN');
      // Native pg and Prisma must return the same snapshot across session offsets.
      await client.query("SET LOCAL TIME ZONE 'America/New_York'");
      await expect(tenant.getFailure(client, id)).resolves.toEqual(first);
      await expect(tenant.retryIfUnchanged(client, id, token)).resolves.toEqual(
        applied,
      );
      await expect(tenant.getFailure(client, id)).resolves.toBeNull();
      await client.query('ROLLBACK');
      await expect(read()).resolves.toMatchObject({ failureToken: token });

      const outcomes = await Promise.all([retry(token), retry(token)]);
      expect(outcomes).toHaveLength(2);
      expect(outcomes).toEqual(expect.arrayContaining([applied, conflict]));
      await expect(retry(token)).resolves.toEqual(conflict);
      expect(
        (
          await client.query(`
        SELECT id, status, failure_token, last_error, processed_at, retry_count,
               next_attempt_at <= now() AS due FROM outbox_events
      `)
        ).rows,
      ).toEqual([
        {
          id,
          status: 'PENDING',
          failure_token: null,
          last_error: null,
          processed_at: null,
          retry_count: 1,
          due: true,
        },
      ]);

      await poller.poll();
      const second = await read();
      expect(second).toMatchObject({ id, retryCount: 2, status: 'FAILED' });
      expect(second!.failureToken).not.toBe(token);
      await expect(retry(token)).resolves.toEqual(conflict);

      // A writer that knows nothing about tokens must also invalidate old approvals.
      await client.query(
        `UPDATE outbox_events SET payload = '{"orderId":"next"}'`,
      );
      await expect(retry(second!.failureToken)).resolves.toEqual(conflict);
      const edited = await read();
      expect(edited!.failureToken).not.toBe(second!.failureToken);
      await client.query(
        'ALTER TABLE outbox_events DISABLE TRIGGER nestarc_outbox_failure_token_v1',
      );
      await expect(read()).resolves.toBeNull();
      await expect(retry(edited!.failureToken)).resolves.toEqual(conflict);
      await client.query(
        'ALTER TABLE outbox_events ENABLE TRIGGER nestarc_outbox_failure_token_v1',
      );
      await expect(tenant.retry(id)).resolves.toEqual(applied);
      await expect(tenant.markFailed(id, 'manual')).resolves.toEqual(applied);
      await expect(retry(edited!.failureToken)).resolves.toEqual(conflict);
      expect((await read())!.failureToken).not.toBe(edited!.failureToken);

      const inserted = await client.query(`
        INSERT INTO outbox_events (tenant_id, event_type, payload, status)
        VALUES ('tenant-a', 'order.created', '{}', 'FAILED') RETURNING failure_token
      `);
      expect(inserted.rows[0].failure_token).toEqual(expect.any(String));
      await client.query(migration('disable'));
      installed = false;
      await expect(read()).resolves.toBeNull();
      await expect(retry(token)).resolves.toEqual(conflict);
      await expect(tenant.retry(id)).resolves.toEqual(applied);
    } finally {
      try {
        await client.query('ROLLBACK');
        if (installed) await client.query(migration('disable'));
      } finally {
        await client.end();
      }
    }
  });
}
