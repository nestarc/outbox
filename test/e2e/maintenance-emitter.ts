import type { TestPrismaClient } from './prisma-client';
import { OutboxEmitter } from '../../src/outbox.emitter';
import { OutboxEvent } from '../../src/outbox.event';

class AuditEvent extends OutboxEvent {
  static readonly eventType = 'audit.logged';

  constructor(readonly event: string) {
    super();
  }
}

export function registerEmitterMaintenance(
  getPrisma: () => TestPrismaClient,
): void {
  it('commits no partial batch when the caller catches a hole after the first chunk', async () => {
    const prisma = getPrisma();
    const emitter = new OutboxEmitter({ prisma });
    const entries = Array.from({ length: 1000 }, () => ({
      event: new AuditEvent('login'),
    }));
    entries.length = 1001;

    await prisma.$transaction(async (tx) => {
      await expect(emitter.emitMany(tx, entries)).rejects.toMatchObject({
        code: 'OUTBOX_INVALID_ENVELOPE',
        field: 'events[1000]',
      });
    });

    expect(await prisma.$queryRaw`SELECT id FROM outbox_events`).toEqual([]);
  });

  it('stores plain and wrapped event fields despite non-stringifiable onEmit errors', async () => {
    const prisma = getPrisma();
    const onEmit = jest.fn().mockRejectedValue(Object.create(null));
    const emitter = new OutboxEmitter({ prisma, hooks: { onEmit } });
    await prisma.$transaction((tx) =>
      emitter.emitMany(tx, [
        new AuditEvent('login'),
        { event: new AuditEvent('logout'), options: { tenantId: 'tenant-1' } },
      ]),
    );

    expect(onEmit).toHaveBeenCalledTimes(2);
    const rows = await prisma.$queryRaw`
      SELECT payload, tenant_id FROM outbox_events ORDER BY tenant_id NULLS FIRST
    `;
    expect(rows).toEqual([
      { payload: { event: 'login' }, tenant_id: null },
      { payload: { event: 'logout' }, tenant_id: 'tenant-1' },
    ]);
  });
}
