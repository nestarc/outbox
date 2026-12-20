import type { OutboxHooks } from '../../src/interfaces/outbox-hooks.interface';
import type { OutboxPublisher } from '../../src/interfaces/outbox-publisher.interface';
import type { PrismaTransactionClient } from '../../src/interfaces/prisma-transaction-client.interface';
import { OutboxPoller } from '../../src/outbox.poller';

function createPoller(
  prisma: PrismaTransactionClient,
  publish: OutboxPublisher['publish'],
  hooks?: OutboxHooks,
) {
  return new OutboxPoller(
    {
      prisma,
      delivery: { mode: 'publisher' },
      polling: { batchSize: 1 },
      lease: { duration: 3000, heartbeatInterval: 30 },
      retry: { initialDelay: 0 },
      hooks,
    },
    { publish },
    { getHandlers: jest.fn() } as any,
    { addInterval: jest.fn(), deleteInterval: jest.fn() } as any,
  );
}

export function registerDeliveryMaintenance(
  getPrisma: () => PrismaTransactionClient,
): void {
  it('skips publishing if another poller recovers the event during onDispatchStart', async () => {
    const prisma = getPrisma();
    await prisma.$executeRaw`
      INSERT INTO outbox_events (event_type, payload)
      VALUES ('lease.before-dispatch', '{}'::jsonb)
    `;
    const recoveredPublish = jest.fn();
    const stalePublish = jest.fn();
    const recovery = createPoller(prisma, recoveredPublish);
    let lostRenewal!: () => void;
    const lost = new Promise<void>((resolve) => {
      lostRenewal = resolve;
    });
    let observedLoss = false;
    const observed: PrismaTransactionClient = {
      $queryRaw: prisma.$queryRaw.bind(prisma),
      async $executeRaw(sql, ...values) {
        const rows = await prisma.$executeRaw(sql, ...values);
        if (rows === 0 && sql.join('').includes('SET lease_expires_at')) {
          observedLoss = true;
          lostRenewal();
        }
        return rows;
      },
    };
    const stale = createPoller(observed, stalePublish, {
      async onDispatchStart({ eventId }) {
        await prisma.$executeRaw`
          UPDATE outbox_events
          SET lease_expires_at = NOW() - INTERVAL '1 second'
          WHERE id = ${eventId}::uuid
        `;
        // The tenth poll recovers expired claims. Wait for proof of loss,
        // without depending on a sleep long enough for a database round trip.
        for (let i = 0; i < 10; i++) await recovery.poll();
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            lost,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 2000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      },
    });

    await stale.poll();
    expect(observedLoss).toBe(true);
    expect(recoveredPublish).toHaveBeenCalledTimes(1);
    expect(stalePublish).not.toHaveBeenCalled();
    expect(
      await prisma.$queryRaw`SELECT status, retry_count FROM outbox_events`,
    ).toEqual([{ status: 'SENT', retry_count: 0 }]);
  });

  it.each([
    [new Error('broker\0error'), 'broker\\0error'],
    [Object.create(null), 'Unprintable error'],
  ] as const)(
    'persists a safe error through retry and terminal failure (case %#)',
    async (error, lastError) => {
      const prisma = getPrisma();
      await prisma.$executeRaw`
        INSERT INTO outbox_events (event_type, payload, max_retries)
        VALUES ('failure.message', '{}'::jsonb, 2)
      `;
      const publish = jest.fn().mockRejectedValue(error);
      const poller = createPoller(prisma, publish, {
        onDispatchStart: () => {
          throw Object.create(null);
        },
      });
      const state = () => prisma.$queryRaw`
        SELECT status, retry_count, last_error, claim_token, lease_expires_at
        FROM outbox_events
      `;
      const expected = {
        last_error: lastError,
        claim_token: null,
        lease_expires_at: null,
      };
      await poller.poll();
      expect(await state()).toEqual([
        { ...expected, status: 'PENDING', retry_count: 1 },
      ]);
      await poller.poll();
      expect(await state()).toEqual([
        { ...expected, status: 'FAILED', retry_count: 2 },
      ]);
      await poller.poll();
      expect(publish).toHaveBeenCalledTimes(2);
    },
  );
}
