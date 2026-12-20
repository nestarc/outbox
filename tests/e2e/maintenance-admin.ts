import type { TestPrismaClient } from './prisma-client';
import {
  OutboxOperatorService,
  OutboxTenantAdminService,
} from '../../src/outbox.admin.service';
import { OutboxSchemaGuard } from '../../src/outbox.schema';

export function registerAdminMaintenance(
  getPrisma: () => TestPrismaClient,
): void {
  it.each(['Asia/Seoul', 'America/New_York'])(
    'keeps admin reads, range filters and purge cutoffs exact in %s',
    async (zone) => {
      await getPrisma().$transaction(async (tx) => {
        await tx.$queryRaw`SELECT set_config('TimeZone', ${zone}, true)`;
        await tx.$executeRaw`
          INSERT INTO outbox_events (
            tenant_id, event_type, payload, status, created_at, updated_at,
            processed_at, next_attempt_at, occurred_at
          )
          SELECT 'clock', kind, '{}', 'SENT', stamp, stamp + interval '1 second',
                 stamp, stamp + interval '2 seconds', stamp - interval '3 seconds'
          FROM (VALUES
            ('old', TIMESTAMPTZ '2026-01-02 03:04:05.122999+00'),
            ('boundary', TIMESTAMPTZ '2026-01-02 03:04:05.123000+00'),
            ('later', TIMESTAMPTZ '2026-01-02 03:04:05.123456+00'),
            ('next', TIMESTAMPTZ '2026-01-02 03:04:05.124000+00')
          ) AS sample(kind, stamp)
        `;
        const scope = new OutboxTenantAdminService({ prisma: tx }).forTenant(
          'clock',
        );
        const after = new Date('2026-01-02T03:04:05.123Z');
        const before = new Date('2026-01-02T03:04:05.124Z');
        const rows = await scope.list({ after, before });
        expect(rows.map((row) => row.eventType)).toEqual(['later', 'boundary']);
        expect(rows[0]).toMatchObject({
          createdAt: after,
          updatedAt: new Date('2026-01-02T03:04:06.123Z'),
          processedAt: after,
          nextAttemptAt: new Date('2026-01-02T03:04:07.123Z'),
          occurredAt: new Date('2026-01-02T03:04:02.123Z'),
        });
        await expect(scope.getById(rows[0].id)).resolves.toEqual(rows[0]);
        const page = await scope.listPage({ after, before, limit: 1 });
        expect(page.records).toEqual([rows[0]]);
        expect(page.nextCursor).toEqual(expect.any(String));
        await expect(
          scope.listPage({ after, before, cursor: page.nextCursor! }),
        ).resolves.toEqual({
          records: [rows[1]],
          nextCursor: null,
        });
        await expect(scope.purgeSent({ before: after })).resolves.toBe(1);
        await expect(scope.purgeSent({ before })).resolves.toBe(2);
        expect((await scope.list()).map((row) => row.eventType)).toEqual([
          'next',
        ]);
      });
    },
  );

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
