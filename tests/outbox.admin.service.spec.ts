import {
  OutboxAdminService,
  OutboxOperatorService,
  OutboxTenantAdminService,
} from '../src/outbox.admin.service';
import type { OutboxOptions } from '../src/interfaces/outbox-options.interface';

const now = new Date('2026-01-02T03:04:05.000Z');

function createDbRow(overrides?: Record<string, unknown>) {
  return {
    id: 'evt-1',
    event_type: 'order.created',
    payload: { orderId: 'order-1' },
    status: 'FAILED',
    created_at: '2026-01-02T03:04:05.000000Z',
    updated_at: now,
    processed_at: null,
    next_attempt_at: now,
    retry_count: 2,
    max_retries: 5,
    last_error: 'handler failed',
    tenant_id: 'tenant-1',
    aggregate_type: 'Order',
    aggregate_id: 'order-1',
    partition_key: 'order-1',
    idempotency_key: 'idem-1',
    correlation_id: 'corr-1',
    causation_id: 'cause-1',
    headers: { source: 'api' },
    occurred_at: now,
    ...overrides,
  };
}

function createMockPrisma() {
  return {
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn(),
    $queryRawUnsafe: jest.fn(),
    $executeRawUnsafe: jest.fn(),
  };
}

function createService(prisma = createMockPrisma()): {
  service: OutboxAdminService;
  prisma: ReturnType<typeof createMockPrisma>;
} {
  const options: OutboxOptions = { prisma };
  return { service: new OutboxAdminService(options), prisma };
}

describe('OutboxAdminService', () => {
  it.each([NaN, Infinity, -Infinity, null, '25'])(
    'rejects invalid list and purge limit %p before any operator or tenant SQL',
    async (input) => {
      const { service, prisma } = createService();
      const tenant = new OutboxTenantAdminService({ prisma }).forTenant(
        'tenant-a',
      );
      const limit = input as number;
      const error = { code: 'OUTBOX_INVALID_CONFIGURATION', option: 'limit' };
      for (const admin of [service, tenant]) {
        await expect(admin.list({ limit })).rejects.toMatchObject(error);
        await expect(admin.listPage({ limit })).rejects.toMatchObject(error);
        await expect(
          admin.purgeSent({ before: now, limit }),
        ).rejects.toMatchObject(error);
      }
      expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
      expect(prisma.$executeRawUnsafe).not.toHaveBeenCalled();
    },
  );

  it.each([
    [undefined, 50],
    [0, 1],
    [1, 1],
    [9.8, 9],
    [500, 500],
    [501, 500],
  ] as const)(
    'normalizes operator and tenant limit %p to %i',
    async (limit, normalized) => {
      const { service, prisma } = createService();
      const tenant = new OutboxTenantAdminService({ prisma }).forTenant(
        'tenant-a',
      );
      prisma.$queryRawUnsafe.mockResolvedValue([]);
      for (const admin of [service, tenant]) {
        await admin.list({ limit });
        await admin.listPage({ limit });
        await admin.purgeSent({ before: now, limit });
      }
      expect(
        prisma.$queryRawUnsafe.mock.calls.map((args) => args.at(-1)),
      ).toEqual([normalized, normalized + 1, normalized, normalized + 1]);
      expect(
        prisma.$executeRawUnsafe.mock.calls.map((args) => args[2]),
      ).toEqual([normalized, normalized]);
    },
  );

  it.each(['retry', 'markFailed'] as const)(
    'rejects an unknown %s CAS result instead of claiming success',
    async (method) => {
      const { service, prisma } = createService();
      prisma.$queryRawUnsafe.mockResolvedValue([{ outcome: 'unexpected' }]);
      await expect(
        method === 'retry'
          ? service.retry('evt-1')
          : service.markFailed('evt-1', 'manual stop'),
      ).rejects.toThrow('Unknown outbox admin mutation outcome');
    },
  );

  it('binds every operator page filter and keeps tenant-scoped pages inside their boundary', async () => {
    const { service, prisma } = createService();
    prisma.$queryRawUnsafe.mockResolvedValue([]);
    const after = new Date('2026-01-01T00:00:00Z');
    const before = new Date('2026-02-01T00:00:00Z');
    await service.listPage({
      status: 'FAILED',
      eventType: 'order.created',
      tenantId: 'tenant-a',
      after,
      before,
    });
    const [sql, ...values] = prisma.$queryRawUnsafe.mock.calls[0];
    expect(sql).toContain('status = $1');
    expect(sql).toContain('event_type = $2');
    expect(sql).toContain('tenant_id = $3');
    expect(sql).toContain('created_at >= $4::timestamptz');
    expect(sql).toContain('created_at < $5::timestamptz');
    expect(values).toEqual([
      'FAILED',
      'order.created',
      'tenant-a',
      after.toISOString(),
      before.toISOString(),
      51,
    ]);
    await new OutboxTenantAdminService({ prisma })
      .forTenant('tenant-b')
      .listPage();
    const [tenantSql, ...tenantValues] = prisma.$queryRawUnsafe.mock.calls[1];
    expect(tenantSql).toContain('tenant_id = $1');
    expect(tenantValues).toEqual(['tenant-b', 51]);
  });

  it.each([
    '',
    ' ',
    'e30=',
    Buffer.from('null').toString('base64url'),
    ...[
      'invalid',
      '2026-01-01',
      '2026-01-02T03:04:05.123Z',
      '2026-02-30T03:04:05.123456Z',
      '2026-13-02T03:04:05.123456Z',
      '2026-01-02T03:04:05.123456+00:00',
      '2026-01-02T03:04:05.1234567Z',
    ].map((createdAt) =>
      Buffer.from(
        JSON.stringify({
          v: 2,
          order: 'created_at_desc_id_desc',
          id: '00000000-0000-4000-8000-000000000001',
          createdAt,
        }),
      ).toString('base64url'),
    ),
  ])(
    'rejects noncanonical or invalid-date cursor %j before querying',
    async (cursor) => {
      const { service, prisma } = createService();
      await expect(service.listPage({ cursor })).rejects.toMatchObject({
        code: 'OUTBOX_INVALID_CURSOR',
      });
      expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
    },
  );
  it('should return status counts and oldest pending/processing ages', async () => {
    const { service, prisma } = createService();
    prisma.$queryRaw.mockResolvedValue([
      {
        pending: 2n,
        processing: 1n,
        sent: 10n,
        failed: 3n,
        oldest_pending_age_ms: 5000,
        oldest_processing_age_ms: null,
      },
    ]);

    await expect(service.getStats()).resolves.toEqual({
      pending: 2,
      processing: 1,
      sent: 10,
      failed: 3,
      oldestPendingAgeMs: 5000,
      oldestProcessingAgeMs: null,
    });
    const [template] = prisma.$queryRaw.mock.calls[0];
    const sql = template.join('');
    expect(sql).toContain("FROM outbox_events WHERE status = 'PENDING'");
    expect(sql).toContain("FROM outbox_events WHERE status = 'PROCESSING'");
    expect(sql).toContain("FROM outbox_events WHERE status = 'SENT'");
    expect(sql).toContain("FROM outbox_events WHERE status = 'FAILED'");
    expect(sql).not.toContain('COUNT(*) FILTER');
  });

  it('should default stats to zeros when the aggregate query returns no rows', async () => {
    const { service, prisma } = createService();
    prisma.$queryRaw.mockResolvedValue([]);

    await expect(service.getStats()).resolves.toEqual({
      pending: 0,
      processing: 0,
      sent: 0,
      failed: 0,
      oldestPendingAgeMs: null,
      oldestProcessingAgeMs: null,
    });
  });

  it('should list records with parameterized filters', async () => {
    const { service, prisma } = createService();
    prisma.$queryRawUnsafe.mockResolvedValue([createDbRow()]);

    const rows = await service.list({
      status: 'FAILED',
      eventType: 'order.created',
      tenantId: 'tenant-1',
      after: new Date('2026-01-01T00:00:00.000Z'),
      before: new Date('2026-01-03T00:00:00.000Z'),
      limit: 25,
    });

    expect(prisma.$queryRawUnsafe).toHaveBeenCalledTimes(1);
    const [sql, ...values] = prisma.$queryRawUnsafe.mock.calls[0];
    expect(sql).toContain('WHERE');
    expect(sql).toContain('status = $1');
    expect(sql).toContain('event_type = $2');
    expect(sql).toContain('tenant_id = $3');
    expect(values).toEqual([
      'FAILED',
      'order.created',
      'tenant-1',
      '2026-01-01T00:00:00.000Z',
      '2026-01-03T00:00:00.000Z',
      25,
    ]);
    expect(rows[0]).toEqual(
      expect.objectContaining({
        id: 'evt-1',
        eventType: 'order.created',
        nextAttemptAt: now,
        tenantId: 'tenant-1',
        aggregateType: 'Order',
        headers: { source: 'api' },
      }),
    );
  });

  it('should list records with default filters and clamp limit to the allowed range', async () => {
    const { service, prisma } = createService();
    prisma.$queryRawUnsafe.mockResolvedValue([
      createDbRow({
        payload: '{"orderId":"order-1"}',
        headers: '{"retry":2}',
        processed_at: '2026-01-02T03:04:05.000Z',
        occurred_at: '2026-01-02T03:04:05.000Z',
      }),
    ]);

    const rows = await service.list({ limit: 9999 });

    const [sql, ...values] = prisma.$queryRawUnsafe.mock.calls[0];
    expect(sql).not.toContain('WHERE');
    expect(sql).toContain('ORDER BY outbox_events.created_at DESC, id DESC');
    expect(values).toEqual([500]);
    expect(rows[0]).toEqual(
      expect.objectContaining({
        payload: { orderId: 'order-1' },
        headers: { retry: '2' },
        processedAt: now,
        occurredAt: now,
      }),
    );
  });

  it('should page with an exclusive versioned created_at and id cursor', async () => {
    const { service, prisma } = createService();
    const firstId = '00000000-0000-4000-8000-000000000003';
    const secondId = '00000000-0000-4000-8000-000000000002';
    prisma.$queryRawUnsafe
      .mockResolvedValueOnce([
        createDbRow({ id: firstId }),
        createDbRow({ id: secondId }),
      ])
      .mockResolvedValueOnce([
        createDbRow({ id: '00000000-0000-4000-8000-000000000001' }),
      ]);

    const first = await service.listPage({ limit: 1 });
    expect(first.records.map((record) => record.id)).toEqual([firstId]);
    expect(first.nextCursor).toEqual(expect.any(String));
    const [firstSql, ...firstValues] = prisma.$queryRawUnsafe.mock.calls[0];
    expect(firstSql).toContain(
      'ORDER BY outbox_events.created_at DESC, id DESC',
    );
    expect(firstSql).toContain("created_at AT TIME ZONE 'UTC'");
    expect(firstSql).toContain('AS created_at');
    expect(firstValues).toEqual([2]);

    const second = await service.listPage({
      limit: 1,
      cursor: first.nextCursor!,
    });
    expect(second.records).toHaveLength(1);
    const [secondSql, ...secondValues] = prisma.$queryRawUnsafe.mock.calls[1];
    expect(secondSql).toContain('(created_at, id) <');
    expect(secondValues).toEqual(['2026-01-02T03:04:05.000000Z', firstId, 2]);
  });

  it('preserves database microseconds in the cursor while returning Date records', async () => {
    const { service, prisma } = createService();
    const firstId = '00000000-0000-4000-8000-000000000003';
    const secondId = '00000000-0000-4000-8000-000000000002';
    const createdAt = new Date('2026-01-02T03:04:05.123Z');
    const preciseCreatedAt = '2026-01-02T03:04:05.123456Z';
    prisma.$queryRawUnsafe
      .mockResolvedValueOnce([
        createDbRow({
          id: firstId,
          created_at: preciseCreatedAt,
        }),
        createDbRow({ id: secondId }),
      ])
      .mockResolvedValueOnce([createDbRow({ id: secondId })]);

    const first = await service.listPage({ limit: 1 });
    expect(first.records[0].createdAt).toEqual(createdAt);
    expect(first.records[0]).not.toHaveProperty('cursor_created_at');
    expect(
      JSON.parse(Buffer.from(first.nextCursor!, 'base64url').toString()),
    ).toEqual({
      v: 2,
      createdAt: preciseCreatedAt,
      id: firstId,
      order: 'created_at_desc_id_desc',
    });

    await service.listPage({ limit: 1, cursor: first.nextCursor! });
    const [sql, ...values] = prisma.$queryRawUnsafe.mock.calls[1];
    expect(sql).toContain('(created_at, id) < ($1::timestamptz, $2::uuid)');
    expect(values).toEqual([preciseCreatedAt, firstId, 2]);
  });

  it.each([1, 3])(
    'rejects unsupported cursor version %i before querying',
    async (v) => {
      const { service, prisma } = createService();
      const cursor = Buffer.from(
        JSON.stringify({
          v,
          order: 'created_at_desc_id_desc',
          id: '00000000-0000-4000-8000-000000000001',
          createdAt:
            v === 1 ? now.toISOString() : '2026-01-02T03:04:05.000000Z',
        }),
      ).toString('base64url');
      await expect(service.listPage({ cursor })).rejects.toMatchObject({
        code: 'OUTBOX_INVALID_CURSOR',
      });
      expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
    },
  );

  it('should reject malformed and unsupported admin cursors', async () => {
    const { service, prisma } = createService();

    await expect(
      service.listPage({ cursor: 'not-a-cursor' }),
    ).rejects.toMatchObject({
      name: 'OutboxCursorError',
      code: 'OUTBOX_INVALID_CURSOR',
    });
    expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it('should clamp list limit to at least one', async () => {
    const { service, prisma } = createService();
    prisma.$queryRawUnsafe.mockResolvedValue([]);

    await service.list({ limit: 0 });

    const [, ...values] = prisma.$queryRawUnsafe.mock.calls[0];
    expect(values).toEqual([1]);
  });

  it('should get a record by id', async () => {
    const { service, prisma } = createService();
    prisma.$queryRawUnsafe.mockResolvedValue([createDbRow({ id: 'evt-2' })]);

    await expect(service.getById('evt-2')).resolves.toEqual(
      expect.objectContaining({ id: 'evt-2' }),
    );

    const [sql, ...values] = prisma.$queryRawUnsafe.mock.calls[0];
    expect(sql).toContain('WHERE id = $1::uuid');
    expect(values).toEqual(['evt-2']);
  });

  it('should return null when getById has no match', async () => {
    const { service, prisma } = createService();
    prisma.$queryRawUnsafe.mockResolvedValue([]);

    await expect(service.getById('evt-missing')).resolves.toBeNull();
  });

  it('should reject dynamic queries when prisma lacks $queryRawUnsafe', async () => {
    const service = new OutboxAdminService({
      prisma: { $queryRaw: jest.fn(), $executeRaw: jest.fn() },
    });

    await expect(service.list()).rejects.toThrow(
      'OutboxAdminService requires prisma.$queryRawUnsafe',
    );
  });

  it('should CAS retry only FAILED records and keep retry_count', async () => {
    const { service, prisma } = createService();
    prisma.$queryRawUnsafe.mockResolvedValue([{ outcome: 'applied' }]);

    await expect(service.retry('evt-1')).resolves.toEqual({
      outcome: 'applied',
    });

    const [sql, ...values] = prisma.$queryRawUnsafe.mock.calls[0];
    expect(sql).toContain('WITH target AS MATERIALIZED');
    expect(sql).toContain("status = 'PENDING'");
    expect(sql).toContain('last_error = NULL');
    expect(sql).toContain('processed_at = NULL');
    expect(sql).toContain('next_attempt_at = NOW()');
    expect(sql).toContain('WHERE id = $1::uuid');
    expect(sql).toContain('current.status = $2');
    expect(sql).toContain("'lost_claim'");
    expect(sql).not.toContain('retry_count = 0');
    expect(values).toEqual(['evt-1', 'FAILED']);
  });

  it.each(['not_found', 'conflict', 'lost_claim'] as const)(
    'should return %s when retry does not apply',
    async (outcome) => {
      const { service, prisma } = createService();
      prisma.$queryRawUnsafe.mockResolvedValue([
        {
          outcome,
          current_status: outcome === 'conflict' ? 'PROCESSING' : null,
        },
      ]);

      await expect(service.retry('evt-1')).resolves.toEqual(
        outcome === 'conflict'
          ? { outcome, currentStatus: 'PROCESSING' }
          : { outcome },
      );
    },
  );

  it('should reject CAS mutations when prisma lacks $queryRawUnsafe', async () => {
    const service = new OutboxAdminService({
      prisma: { $queryRaw: jest.fn(), $executeRaw: jest.fn() },
    });

    await expect(service.retry('evt-1')).rejects.toThrow(
      'OutboxAdminService requires prisma.$queryRawUnsafe',
    );
  });

  it('should reject dynamic updates when prisma lacks $executeRawUnsafe', async () => {
    const service = new OutboxAdminService({
      prisma: { $queryRaw: jest.fn(), $executeRaw: jest.fn() },
    });

    await expect(service.retryMany(['evt-1'])).rejects.toThrow(
      'OutboxAdminService requires prisma.$executeRawUnsafe',
    );
  });

  it('should retry many failed records', async () => {
    const { service, prisma } = createService();
    prisma.$executeRawUnsafe.mockResolvedValue(2);

    await expect(service.retryMany(['evt-1', 'evt-2'])).resolves.toBe(2);

    const [sql, ...values] = prisma.$executeRawUnsafe.mock.calls[0];
    expect(sql).toContain('id IN ($1::uuid, $2::uuid)');
    expect(sql).toContain('status = $3');
    expect(sql).toContain('processed_at = NULL');
    expect(sql).toContain('next_attempt_at = NOW()');
    expect(values).toEqual(['evt-1', 'evt-2', 'FAILED']);
  });

  it('should deduplicate and chunk retryMany below the bind limit', async () => {
    const { service, prisma } = createService();
    const ids = Array.from(
      { length: 10_001 },
      (_, index) =>
        `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    );
    prisma.$executeRawUnsafe
      .mockResolvedValueOnce(10_000)
      .mockResolvedValueOnce(1);

    await expect(service.retryMany([...ids, ids[0]])).resolves.toBe(10_001);

    expect(prisma.$executeRawUnsafe).toHaveBeenCalledTimes(2);
    const [firstSql, ...firstValues] = prisma.$executeRawUnsafe.mock.calls[0];
    const [secondSql, ...secondValues] = prisma.$executeRawUnsafe.mock.calls[1];
    expect(firstSql).toContain('status = $10001');
    expect(firstValues).toHaveLength(10_001);
    expect(secondSql).toContain('id IN ($1::uuid)');
    expect(secondValues).toEqual([ids[10_000], 'FAILED']);
  });

  it('rejects retryMany if a later chunk fails after an earlier one succeeds', async () => {
    const { service, prisma } = createService();
    const ids = Array.from(
      { length: 10_001 },
      (_, index) =>
        `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    );
    prisma.$executeRawUnsafe
      .mockResolvedValueOnce(10_000)
      .mockRejectedValueOnce(new Error('database unavailable'));

    await expect(service.retryMany(ids)).rejects.toThrow(
      'database unavailable',
    );
    expect(prisma.$executeRawUnsafe).toHaveBeenCalledTimes(2);
  });

  it('should no-op retryMany for empty ids', async () => {
    const { service, prisma } = createService();

    await expect(service.retryMany([])).resolves.toBe(0);
    expect(prisma.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it('should CAS mark only PENDING records as failed with terminal invariants', async () => {
    const { service, prisma } = createService();
    prisma.$queryRawUnsafe.mockResolvedValue([{ outcome: 'applied' }]);

    await expect(service.markFailed('evt-1', 'manual stop')).resolves.toEqual({
      outcome: 'applied',
    });

    const [sql, ...values] = prisma.$queryRawUnsafe.mock.calls[0];
    expect(sql).toContain('WITH target AS MATERIALIZED');
    expect(sql).toContain("status = 'FAILED'");
    expect(sql).toContain('last_error = $2');
    expect(sql).toContain('processed_at = NOW()');
    expect(sql).toContain('next_attempt_at = NULL');
    expect(sql).toContain("current.status = 'PENDING'");
    expect(sql).not.toContain("current.status = 'PROCESSING'");
    expect(values).toEqual(['evt-1', 'manual stop']);
  });

  it.each(['not_found', 'conflict', 'lost_claim'] as const)(
    'should return %s when markFailed does not apply',
    async (outcome) => {
      const { service, prisma } = createService();
      prisma.$queryRawUnsafe.mockResolvedValue([
        {
          outcome,
          current_status: outcome === 'conflict' ? 'PROCESSING' : null,
        },
      ]);

      await expect(service.markFailed('evt-1', 'manual stop')).resolves.toEqual(
        outcome === 'conflict'
          ? { outcome, currentStatus: 'PROCESSING' }
          : { outcome },
      );
    },
  );

  it('should purge only SENT rows older than the cutoff', async () => {
    const { service, prisma } = createService();
    const before = new Date('2026-01-01T00:00:00.000Z');
    prisma.$executeRawUnsafe.mockResolvedValue(10);

    await expect(service.purgeSent({ before, limit: 10 })).resolves.toBe(10);

    const [sql, ...values] = prisma.$executeRawUnsafe.mock.calls[0];
    expect(sql).toContain("status = 'SENT'");
    expect(sql).toContain('processed_at < $1::timestamptz');
    expect(sql).toContain('LIMIT $2');
    expect(values).toEqual([before.toISOString(), 10]);
  });

  it('should evaluate health thresholds from stats', async () => {
    const { service, prisma } = createService();
    prisma.$queryRaw.mockResolvedValue([
      {
        pending: 4,
        processing: 0,
        sent: 10,
        failed: 3,
        oldest_pending_age_ms: 60000,
        oldest_processing_age_ms: null,
      },
    ]);

    await expect(
      service.getHealth({
        maxOldestPendingAgeMs: 30000,
        maxFailedCount: 1,
      }),
    ).resolves.toEqual({
      ok: false,
      stats: expect.objectContaining({ pending: 4, failed: 3 }),
      reasons: [
        'oldest pending event age 60000ms exceeds threshold 30000ms',
        'failed event count 3 exceeds threshold 1',
      ],
    });
  });

  it('should report healthy when thresholds are not exceeded', async () => {
    const { service, prisma } = createService();
    prisma.$queryRaw.mockResolvedValue([
      {
        pending: '0',
        processing: '0',
        sent: '10',
        failed: '0',
        oldest_pending_age_ms: null,
        oldest_processing_age_ms: null,
      },
    ]);

    await expect(
      service.getHealth({
        maxOldestPendingAgeMs: 30000,
        maxFailedCount: 1,
      }),
    ).resolves.toEqual({
      ok: true,
      stats: expect.objectContaining({ sent: 10, failed: 0 }),
      reasons: [],
    });
  });
});

describe('tenant admin boundary', () => {
  it('keeps OutboxAdminService as the privileged operator compatibility alias', () => {
    expect(OutboxAdminService).toBe(OutboxOperatorService);
  });

  it('adds the expected tenant predicate to every tenant-facing read', async () => {
    const prisma = createMockPrisma();
    const tenantAdmin = new OutboxTenantAdminService({ prisma });
    const scoped = tenantAdmin.forTenant('tenant-a');
    prisma.$queryRawUnsafe
      .mockResolvedValueOnce([createDbRow({ tenant_id: 'tenant-a' })])
      .mockResolvedValueOnce([createDbRow({ tenant_id: 'tenant-a' })])
      .mockResolvedValueOnce([
        {
          pending: 1,
          processing: 0,
          sent: 0,
          failed: 0,
          oldest_pending_age_ms: 100,
          oldest_processing_age_ms: null,
        },
      ]);

    await scoped.list({ status: 'PENDING' });
    await scoped.getById('evt-a');
    await scoped.getStats();

    const [listSql, ...listValues] = prisma.$queryRawUnsafe.mock.calls[0];
    expect(listSql).toContain('tenant_id = $1');
    expect(listSql).toContain('status = $2');
    expect(listValues).toEqual(['tenant-a', 'PENDING', 50]);

    const [getSql, ...getValues] = prisma.$queryRawUnsafe.mock.calls[1];
    expect(getSql).toContain('id = $1::uuid');
    expect(getSql).toContain('tenant_id = $2');
    expect(getValues).toEqual(['evt-a', 'tenant-a']);

    const [statsSql, ...statsValues] = prisma.$queryRawUnsafe.mock.calls[2];
    expect(statsSql).toContain('WHERE tenant_id = $1');
    expect(statsValues).toEqual(['tenant-a']);
  });

  it('adds the expected tenant predicate to every tenant-facing mutation', async () => {
    const prisma = createMockPrisma();
    const scoped = new OutboxTenantAdminService({ prisma }).forTenant(
      'tenant-a',
    );
    prisma.$queryRawUnsafe
      .mockResolvedValueOnce([{ outcome: 'applied' }])
      .mockResolvedValueOnce([{ outcome: 'applied' }]);
    prisma.$executeRawUnsafe.mockResolvedValueOnce(1).mockResolvedValueOnce(1);

    await scoped.retry('evt-a');
    await scoped.markFailed('evt-a', 'operator stop');
    await scoped.retryMany(['evt-a', 'evt-b']);
    await scoped.purgeSent({ before: now, limit: 10 });

    const [retrySql, ...retryValues] = prisma.$queryRawUnsafe.mock.calls[0];
    expect(retrySql).toContain('tenant_id = $3');
    expect(retrySql).toContain('current.tenant_id = $3');
    expect(retryValues).toEqual(['evt-a', 'FAILED', 'tenant-a']);

    const [failedSql, ...failedValues] = prisma.$queryRawUnsafe.mock.calls[1];
    expect(failedSql).toContain('tenant_id = $3');
    expect(failedSql).toContain('current.tenant_id = $3');
    expect(failedValues).toEqual(['evt-a', 'operator stop', 'tenant-a']);

    const [manySql, ...manyValues] = prisma.$executeRawUnsafe.mock.calls[0];
    expect(manySql).toContain('tenant_id = $4');
    expect(manyValues).toEqual(['evt-a', 'evt-b', 'FAILED', 'tenant-a']);

    const [purgeSql, ...purgeValues] = prisma.$executeRawUnsafe.mock.calls[1];
    expect(purgeSql).toContain('tenant_id = $3');
    expect(purgeValues).toEqual([now.toISOString(), 10, 'tenant-a']);
  });

  it.each([undefined, null, 42, '', ' ', ' tenant-a', 'tenant-a '])(
    'rejects invalid tenant admin scope %p before SQL',
    (tenantId) => {
      const prisma = createMockPrisma();
      const tenantAdmin = new OutboxTenantAdminService({ prisma });

      expect(() => tenantAdmin.forTenant(tenantId as string)).toThrow(
        'Outbox tenant admin scope requires a non-empty canonical tenant id',
      );
      expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
      expect(prisma.$executeRawUnsafe).not.toHaveBeenCalled();
    },
  );
});

describe('conditional tenant retry', () => {
  const id = '693d298a-18fd-4dd6-8ca4-a96c3ced09e3';
  const token = '9ba2c846-d7a5-4eb0-a962-423c9111a223';
  const row = createDbRow({ id, failure_token: token });

  function setup() {
    const prisma = createMockPrisma();
    const tenant = new OutboxTenantAdminService({ prisma }).forTenant(
      'tenant-1',
    );
    return { tenant, prisma };
  }

  it('returns a token only from a matching tenant failure on the supplied tx', async () => {
    const { tenant, prisma } = setup();
    const tx = { $queryRawUnsafe: jest.fn().mockResolvedValue([row]) };
    await expect(
      tenant.getFailure(tx, id.toUpperCase()),
    ).resolves.toMatchObject({
      id,
      tenantId: 'tenant-1',
      eventType: 'order.created',
      payload: { orderId: 'order-1' },
      failureToken: token,
      status: 'FAILED',
    });
    expect(tx.$queryRawUnsafe).toHaveBeenCalledWith(
      expect.stringContaining("o.status = 'FAILED'"),
      'tenant-1',
      id.toUpperCase(),
    );
    expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it.each(
    [
      [],
      [{ ...row, failure_token: null }],
      [{ ...row, failure_token: 'invalid' }],
      [{ ...row, tenant_id: 'tenant-2' }],
      [{ ...row, id: token }],
      [{ ...row, status: 'SENT' }],
    ].map((rows) => ({ rows })),
  )('withholds invalid or mismatched snapshots %#', async ({ rows }) => {
    const { tenant } = setup();
    const tx = { query: jest.fn().mockResolvedValue({ rows }) };
    await expect(tenant.getFailure(tx, id)).resolves.toBeNull();
  });

  it('binds the tenant, event and reviewed failure to one update with no fallback', async () => {
    const { tenant, prisma } = setup();
    const query = jest
      .fn()
      .mockResolvedValueOnce({ rows: [{ id }] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(
      tenant.retryIfUnchanged({ query }, id, token),
    ).resolves.toEqual({ outcome: 'applied' });
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, values] = query.mock.calls[0];
    expect(sql).toContain('UPDATE outbox_events AS o');
    expect(sql).toContain(
      "o.tenant_id = $1 AND o.id = $2::uuid AND o.status = 'FAILED'",
    );
    expect(sql).toContain("->>'failure_token') = $3::uuid::text");
    expect(sql).toContain('nestarc_outbox_failure_token_v1');
    expect(values).toEqual(['tenant-1', id, token]);
    await expect(
      tenant.retryIfUnchanged({ query }, id, token),
    ).resolves.toEqual({ outcome: 'conflict' });
    expect(query).toHaveBeenCalledTimes(2);
    expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
    expect(prisma.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it('rejects invalid input and invalid clients before SQL', async () => {
    const { tenant } = setup();
    const query = jest.fn();
    const tx = { query };
    await expect(tenant.getFailure(tx, 'bad')).rejects.toMatchObject({
      option: 'eventId',
    });
    await expect(
      tenant.retryIfUnchanged(tx, id, null as unknown as string),
    ).rejects.toMatchObject({ option: 'failureToken' });
    await expect(tenant.retryIfUnchanged(tx, id, 'bad')).rejects.toMatchObject({
      option: 'failureToken',
    });
    for (const invalid of [
      null,
      {},
      { query: 1 },
      { query, totalCount: 1 },
      { $connect: jest.fn(), $queryRawUnsafe: query },
      { $queryRawUnsafe: 1 },
    ]) {
      await expect(
        tenant.getFailure(invalid as unknown as typeof tx, id),
      ).rejects.toMatchObject({ option: 'tx' });
    }
    expect(query).not.toHaveBeenCalled();
  });

  it('propagates transaction errors to the caller', async () => {
    const { tenant, prisma } = setup();
    const query = jest.fn().mockRejectedValue(new Error('connection closed'));
    await expect(tenant.retryIfUnchanged({ query }, id, token)).rejects.toThrow(
      'connection closed',
    );
    expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });
});
