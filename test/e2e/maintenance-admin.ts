import type { TestPrismaClient } from './prisma-client';
import {
  OutboxOperatorService,
  OutboxTenantAdminService,
} from '../../src/outbox.admin.service';
import { OutboxSchemaGuard } from '../../src/outbox.schema';

export function registerAdminMaintenance(
  getPrisma: () => TestPrismaClient,
): void {
  it('rejects a NaN limit without deleting history and preserves bounded tenant purges', async () => {
    const prisma = getPrisma();
    const operator = new OutboxOperatorService({ prisma });
    const scoped = new OutboxTenantAdminService({ prisma }).forTenant('a');
    await prisma.$executeRaw`
      INSERT INTO outbox_events (event_type, payload, status, processed_at, tenant_id)
      SELECT 'purge.test', '{}', 'SENT', '2024-01-01',
        CASE WHEN i <= 600 THEN 'a' ELSE 'b' END
      FROM generate_series(1, 607) AS i
    `;
    const before = new Date('2025-01-01T00:00:00Z');
    for (const admin of [operator, scoped]) {
      await expect(
        admin.purgeSent({ before, limit: NaN }),
      ).rejects.toMatchObject({
        code: 'OUTBOX_INVALID_CONFIGURATION',
        option: 'limit',
      });
    }
    expect((await operator.getStats()).sent).toBe(607);
    await expect(scoped.purgeSent({ before, limit: 9999 })).resolves.toBe(500);
    await expect(scoped.purgeSent({ before })).resolves.toBe(50);
    expect((await scoped.getStats()).sent).toBe(50);
    expect((await operator.getStats()).sent).toBe(57);
  });

  it('checks the outbox relation selected by a multi-schema search path', async () => {
    await getPrisma().$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT set_config('search_path', 'pg_catalog, ' || current_setting('search_path'), true)
      `;
      await expect(
        new OutboxSchemaGuard({ prisma: tx }).assertCompatible(),
      ).resolves.toBeUndefined();
    });
  });

  it('requires a primary key on id alone regardless of its name', async () => {
    const rollback = new Error('roll back schema changes');
    await expect(
      getPrisma().$transaction(async (tx) => {
        const inspect = () =>
          new OutboxSchemaGuard({ prisma: tx }).assertCompatible();
        const missingKey = {
          code: 'OUTBOX_SCHEMA_MISMATCH',
          actualVersion: 'incomplete-current',
          missing: ['constraint:PRIMARY KEY (id)'],
        };
        await tx.$executeRaw`ALTER TABLE outbox_events RENAME CONSTRAINT outbox_events_pkey TO renamed_pk`;
        await expect(inspect()).resolves.toBeUndefined();
        await tx.$executeRaw`ALTER TABLE outbox_events DROP CONSTRAINT renamed_pk`;
        await expect(inspect()).rejects.toMatchObject(missingKey);
        await tx.$executeRaw`ALTER TABLE outbox_events ADD PRIMARY KEY (id, event_type)`;
        await expect(inspect()).rejects.toMatchObject(missingKey);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });
}
