import { Inject, Injectable } from '@nestjs/common';
import { OUTBOX_OPTIONS } from './outbox.constants';
import type {
  OutboxHealth,
  OutboxHealthOptions,
  OutboxListPage,
  OutboxListOptions,
  OutboxAdminMutationResult,
  OutboxConditionalRetryResult,
  OutboxFailure,
  OutboxRetryTransaction,
  OutboxStats,
  OutboxTenantListOptions,
} from './interfaces/outbox-admin.interface';
import type { OutboxOptions } from './interfaces/outbox-options.interface';
import { parsePersistedOutboxRecord } from './outbox-invariants';
import type { OutboxRecord } from './interfaces/outbox-record.interface';
import { OutboxCursorError } from './errors/outbox-cursor.error';
import { OutboxConfigurationError } from './errors/outbox-configuration.error';

const DEFAULT_ADMIN_LIMIT = 50;
const MAX_ADMIN_LIMIT = 500;
// Leaves ample room below PostgreSQL's bind-parameter limit for the status and
// optional tenant predicate while keeping each statement reasonably sized.
const RETRY_MANY_CHUNK_SIZE = 10_000;

// Some drivers strip the session offset on timestamptz reads and Date binds.
// Use explicit UTC text in both directions and order by the indexed table
// column, never its formatted SELECT alias. Preserve all six cursor digits.
const RECORD_SELECT = `
  id,
  event_type,
  payload,
  status,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
  to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at,
  to_char(processed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS processed_at,
  to_char(next_attempt_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS next_attempt_at,
  retry_count,
  max_retries,
  last_error,
  tenant_id,
  aggregate_type,
  aggregate_id,
  partition_key,
  idempotency_key,
  correlation_id,
  causation_id,
  headers,
  to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at
`;

type OutboxStatsRow = {
  pending: number | bigint | string | null;
  processing: number | bigint | string | null;
  sent: number | bigint | string | null;
  failed: number | bigint | string | null;
  oldest_pending_age_ms: number | bigint | string | null;
  oldest_processing_age_ms: number | bigint | string | null;
};

type OutboxPageRow = Record<string, unknown> & {
  created_at: string;
};

type AdminCursorV2 = {
  v: 2;
  createdAt: string;
  id: string;
  order: 'created_at_desc_id_desc';
};

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

abstract class OutboxAdminBase<TListOptions extends OutboxListOptions> {
  protected constructor(
    protected readonly options: OutboxOptions,
    private readonly expectedTenantId: string | null,
  ) {}

  async getStats(): Promise<OutboxStats> {
    const rows = this.expectedTenantId
      ? await this.queryRawUnsafe<OutboxStatsRow[]>(
          `
            SELECT
              pending.count AS pending,
              processing.count AS processing,
              sent.count AS sent,
              failed.count AS failed,
              EXTRACT(EPOCH FROM (NOW() - pending.oldest_at)) * 1000 AS oldest_pending_age_ms,
              EXTRACT(EPOCH FROM (NOW() - processing.oldest_at)) * 1000 AS oldest_processing_age_ms
            FROM
              (SELECT COUNT(*) AS count, MIN(created_at) AS oldest_at
               FROM outbox_events WHERE tenant_id = $1 AND status = 'PENDING') pending,
              (SELECT COUNT(*) AS count, MIN(updated_at) AS oldest_at
               FROM outbox_events WHERE tenant_id = $1 AND status = 'PROCESSING') processing,
              (SELECT COUNT(*) AS count
               FROM outbox_events WHERE tenant_id = $1 AND status = 'SENT') sent,
              (SELECT COUNT(*) AS count
               FROM outbox_events WHERE tenant_id = $1 AND status = 'FAILED') failed
          `,
          this.expectedTenantId,
        )
      : await this.options.prisma.$queryRaw<OutboxStatsRow[]>`
          SELECT
            pending.count AS pending,
            processing.count AS processing,
            sent.count AS sent,
            failed.count AS failed,
            EXTRACT(EPOCH FROM (NOW() - pending.oldest_at)) * 1000 AS oldest_pending_age_ms,
            EXTRACT(EPOCH FROM (NOW() - processing.oldest_at)) * 1000 AS oldest_processing_age_ms
          FROM
            (SELECT COUNT(*) AS count, MIN(created_at) AS oldest_at
             FROM outbox_events WHERE status = 'PENDING') pending,
            (SELECT COUNT(*) AS count, MIN(updated_at) AS oldest_at
             FROM outbox_events WHERE status = 'PROCESSING') processing,
            (SELECT COUNT(*) AS count
             FROM outbox_events WHERE status = 'SENT') sent,
            (SELECT COUNT(*) AS count
             FROM outbox_events WHERE status = 'FAILED') failed
        `;
    const row = rows[0] ?? {};

    return {
      pending: this.toNumber(row.pending),
      processing: this.toNumber(row.processing),
      sent: this.toNumber(row.sent),
      failed: this.toNumber(row.failed),
      oldestPendingAgeMs: this.toNullableNumber(row.oldest_pending_age_ms),
      oldestProcessingAgeMs: this.toNullableNumber(
        row.oldest_processing_age_ms,
      ),
    };
  }

  async list(
    options: TListOptions = {} as TListOptions,
  ): Promise<OutboxRecord[]> {
    const values: unknown[] = [];
    const where: string[] = [];

    if (this.expectedTenantId) {
      values.push(this.expectedTenantId);
      where.push(`tenant_id = $${values.length}`);
    }

    if (options.status) {
      values.push(options.status);
      where.push(`status = $${values.length}`);
    }

    if (options.eventType) {
      values.push(options.eventType);
      where.push(`event_type = $${values.length}`);
    }

    if (!this.expectedTenantId && options.tenantId) {
      values.push(options.tenantId);
      where.push(`tenant_id = $${values.length}`);
    }

    if (options.after) {
      values.push(options.after.toISOString());
      where.push(`created_at >= $${values.length}::timestamptz`);
    }

    if (options.before) {
      values.push(options.before.toISOString());
      where.push(`created_at < $${values.length}::timestamptz`);
    }

    const limit = this.normalizeLimit(options.limit);
    values.push(limit);

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = await this.queryRawUnsafe<Record<string, unknown>[]>(
      `
        SELECT ${RECORD_SELECT}
        FROM outbox_events
        ${whereSql}
        ORDER BY outbox_events.created_at DESC, id DESC
        LIMIT $${values.length}
      `,
      ...values,
    );

    return rows.map((row) => this.mapRecord(row));
  }

  /**
   * Deterministic descending pagination. The cursor is an opaque, versioned,
   * exclusive boundary over `(created_at, id)` with PostgreSQL microsecond
   * precision. Version 1 cursors must be restarted from the first page.
   */
  async listPage(
    options: TListOptions & { cursor?: string } = {} as TListOptions,
  ): Promise<OutboxListPage> {
    const values: unknown[] = [];
    const where: string[] = [];

    if (this.expectedTenantId) {
      values.push(this.expectedTenantId);
      where.push(`tenant_id = $${values.length}`);
    }

    if (options.status) {
      values.push(options.status);
      where.push(`status = $${values.length}`);
    }

    if (options.eventType) {
      values.push(options.eventType);
      where.push(`event_type = $${values.length}`);
    }

    if (!this.expectedTenantId && options.tenantId) {
      values.push(options.tenantId);
      where.push(`tenant_id = $${values.length}`);
    }

    if (options.after) {
      values.push(options.after.toISOString());
      where.push(`created_at >= $${values.length}::timestamptz`);
    }

    if (options.before) {
      values.push(options.before.toISOString());
      where.push(`created_at < $${values.length}::timestamptz`);
    }

    if (options.cursor !== undefined) {
      const cursor = this.decodeCursor(options.cursor);
      values.push(cursor.createdAt);
      const createdAtIndex = values.length;
      values.push(cursor.id);
      const idIndex = values.length;
      where.push(
        `(created_at, id) < ($${createdAtIndex}::timestamptz, $${idIndex}::uuid)`,
      );
    }

    const limit = this.normalizeLimit(options.limit);
    values.push(limit + 1);

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = await this.queryRawUnsafe<OutboxPageRow[]>(
      `
        SELECT ${RECORD_SELECT}
        FROM outbox_events
        ${whereSql}
        ORDER BY outbox_events.created_at DESC, id DESC
        LIMIT $${values.length}
      `,
      ...values,
    );

    const hasNextPage = rows.length > limit;
    const records = rows.slice(0, limit).map((row) => this.mapRecord(row));
    const boundary = records.at(-1);

    return {
      records,
      nextCursor:
        hasNextPage && boundary
          ? this.encodeCursor(boundary, rows[records.length - 1].created_at)
          : null,
    };
  }

  async getById(id: string): Promise<OutboxRecord | null> {
    const values: unknown[] = [id];
    let tenantSql = '';
    if (this.expectedTenantId) {
      values.push(this.expectedTenantId);
      tenantSql = `AND tenant_id = $${values.length}`;
    }
    const rows = await this.queryRawUnsafe<Record<string, unknown>[]>(
      `
        SELECT ${RECORD_SELECT}
        FROM outbox_events
        WHERE id = $1::uuid
          ${tenantSql}
        LIMIT 1
      `,
      ...values,
    );

    return rows[0] ? this.mapRecord(rows[0]) : null;
  }

  async retry(id: string): Promise<OutboxAdminMutationResult> {
    const values: unknown[] = [id, 'FAILED'];
    let targetTenantSql = '';
    let currentTenantSql = '';
    if (this.expectedTenantId) {
      values.push(this.expectedTenantId);
      targetTenantSql = `AND tenant_id = $${values.length}`;
      currentTenantSql = `AND current.tenant_id = $${values.length}`;
    }
    const rows = await this.queryRawUnsafe<
      Array<{ outcome: string; current_status: unknown }>
    >(
      `
        WITH target AS MATERIALIZED (
          SELECT id, status
          FROM outbox_events
          WHERE id = $1::uuid
            ${targetTenantSql}
        ),
        updated AS (
          UPDATE outbox_events AS current
          SET status = 'PENDING',
              claim_token = NULL,
              lease_expires_at = NULL,
              last_error = NULL,
              processed_at = NULL,
              next_attempt_at = NOW(),
              updated_at = NOW()
          WHERE current.id = $1::uuid
            AND current.status = $2
            ${currentTenantSql}
            AND EXISTS (
              SELECT 1
              FROM target
              WHERE target.id = current.id
                AND target.status = $2
            )
          RETURNING current.id
        )
        SELECT
          CASE
            WHEN EXISTS (SELECT 1 FROM updated) THEN 'applied'
            WHEN NOT EXISTS (SELECT 1 FROM target) THEN 'not_found'
            WHEN (SELECT status FROM target) <> $2 THEN 'conflict'
            ELSE 'lost_claim'
          END AS outcome,
          (SELECT status FROM target) AS current_status
      `,
      ...values,
    );

    return this.mapMutationResult(rows[0]);
  }

  async retryMany(ids: string[]): Promise<number> {
    if (ids.length === 0) return 0;

    // Chunks commit independently. A previously retried row can fail again
    // before a caller resumes, so replaying the full list can requeue it twice.
    const uniqueIds = [...new Set(ids)];
    let updated = 0;
    for (
      let offset = 0;
      offset < uniqueIds.length;
      offset += RETRY_MANY_CHUNK_SIZE
    ) {
      const chunk = uniqueIds.slice(offset, offset + RETRY_MANY_CHUNK_SIZE);
      const placeholders = chunk
        .map((_, index) => `$${index + 1}::uuid`)
        .join(', ');
      const statusIndex = chunk.length + 1;
      const tenantIndex = statusIndex + 1;
      const tenantSql = this.expectedTenantId
        ? `AND tenant_id = $${tenantIndex}`
        : '';
      const values: unknown[] = [...chunk, 'FAILED'];
      if (this.expectedTenantId) values.push(this.expectedTenantId);

      updated += await this.executeRawUnsafe(
        `
          UPDATE outbox_events
          SET status = 'PENDING',
              claim_token = NULL,
              lease_expires_at = NULL,
              last_error = NULL,
              processed_at = NULL,
              next_attempt_at = NOW(),
              updated_at = NOW()
          WHERE id IN (${placeholders})
            AND status = $${statusIndex}
            ${tenantSql}
        `,
        ...values,
      );
    }

    return updated;
  }

  async markFailed(
    id: string,
    reason: string,
  ): Promise<OutboxAdminMutationResult> {
    const values: unknown[] = [id, reason];
    let targetTenantSql = '';
    let currentTenantSql = '';
    if (this.expectedTenantId) {
      values.push(this.expectedTenantId);
      targetTenantSql = `AND tenant_id = $${values.length}`;
      currentTenantSql = `AND current.tenant_id = $${values.length}`;
    }
    const rows = await this.queryRawUnsafe<
      Array<{ outcome: string; current_status: unknown }>
    >(
      `
        WITH target AS MATERIALIZED (
          SELECT id, status
          FROM outbox_events
          WHERE id = $1::uuid
            ${targetTenantSql}
        ),
        updated AS (
          UPDATE outbox_events AS current
          SET status = 'FAILED',
              claim_token = NULL,
              lease_expires_at = NULL,
              last_error = $2,
              processed_at = NOW(),
              next_attempt_at = NULL,
              updated_at = NOW()
          WHERE current.id = $1::uuid
            AND current.status = 'PENDING'
            ${currentTenantSql}
            AND EXISTS (
              SELECT 1
              FROM target
              WHERE target.id = current.id
                AND target.status = 'PENDING'
            )
          RETURNING current.id
        )
        SELECT
          CASE
            WHEN EXISTS (SELECT 1 FROM updated) THEN 'applied'
            WHEN NOT EXISTS (SELECT 1 FROM target) THEN 'not_found'
            WHEN (SELECT status FROM target) <> 'PENDING' THEN 'conflict'
            ELSE 'lost_claim'
          END AS outcome,
          (SELECT status FROM target) AS current_status
      `,
      ...values,
    );

    return this.mapMutationResult(rows[0]);
  }

  async purgeSent(options: { before: Date; limit?: number }): Promise<number> {
    const limit = this.normalizeLimit(options.limit);
    const values: unknown[] = [options.before.toISOString(), limit];
    let candidateTenantSql = '';
    let deleteTenantSql = '';
    if (this.expectedTenantId) {
      values.push(this.expectedTenantId);
      candidateTenantSql = `AND tenant_id = $${values.length}`;
      deleteTenantSql = `AND tenant_id = $${values.length}`;
    }

    return this.executeRawUnsafe(
      `
        WITH candidates AS (
          SELECT id
          FROM outbox_events
          WHERE status = 'SENT'
            AND processed_at < $1::timestamptz
            ${candidateTenantSql}
          ORDER BY processed_at ASC
          LIMIT $2
          FOR UPDATE SKIP LOCKED
        )
        DELETE FROM outbox_events
        WHERE id IN (SELECT id FROM candidates)
          ${deleteTenantSql}
      `,
      ...values,
    );
  }

  async getHealth(options: OutboxHealthOptions = {}): Promise<OutboxHealth> {
    const stats = await this.getStats();
    const reasons: string[] = [];

    if (
      options.maxOldestPendingAgeMs !== undefined &&
      stats.oldestPendingAgeMs !== null &&
      stats.oldestPendingAgeMs > options.maxOldestPendingAgeMs
    ) {
      reasons.push(
        `oldest pending event age ${stats.oldestPendingAgeMs}ms exceeds threshold ${options.maxOldestPendingAgeMs}ms`,
      );
    }

    if (
      options.maxFailedCount !== undefined &&
      stats.failed > options.maxFailedCount
    ) {
      reasons.push(
        `failed event count ${stats.failed} exceeds threshold ${options.maxFailedCount}`,
      );
    }

    return {
      ok: reasons.length === 0,
      stats,
      reasons,
    };
  }

  private async queryRawUnsafe<T>(
    sql: string,
    ...values: unknown[]
  ): Promise<T> {
    const queryRawUnsafe = this.options.prisma.$queryRawUnsafe;
    if (!queryRawUnsafe) {
      throw new Error(
        'OutboxAdminService requires prisma.$queryRawUnsafe for parameterized dynamic queries',
      );
    }

    return queryRawUnsafe.call(this.options.prisma, sql, ...values);
  }

  private async executeRawUnsafe(
    sql: string,
    ...values: unknown[]
  ): Promise<number> {
    const executeRawUnsafe = this.options.prisma.$executeRawUnsafe;
    if (!executeRawUnsafe) {
      throw new Error(
        'OutboxAdminService requires prisma.$executeRawUnsafe for parameterized dynamic updates',
      );
    }

    return executeRawUnsafe.call(this.options.prisma, sql, ...values);
  }

  private mapRecord(row: Record<string, unknown>): OutboxRecord {
    return parsePersistedOutboxRecord(row);
  }

  private encodeCursor(record: OutboxRecord, createdAt: string): string {
    const cursor: AdminCursorV2 = {
      v: 2,
      // The public record uses Date (milliseconds); only the database text
      // retains the complete boundary needed for keyset pagination.
      createdAt,
      id: record.id,
      order: 'created_at_desc_id_desc',
    };
    return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
  }

  private decodeCursor(cursor: string): { createdAt: string; id: string } {
    try {
      if (cursor.length === 0 || /\s/.test(cursor)) {
        throw new Error('empty cursor');
      }
      const bytes = Buffer.from(cursor, 'base64url');
      if (bytes.toString('base64url') !== cursor) {
        throw new Error('non-canonical cursor');
      }
      const parsed: unknown = JSON.parse(bytes.toString('utf8'));
      if (
        parsed === null ||
        typeof parsed !== 'object' ||
        (parsed as Partial<AdminCursorV2>).v !== 2 ||
        (parsed as Partial<AdminCursorV2>).order !==
          'created_at_desc_id_desc' ||
        typeof (parsed as Partial<AdminCursorV2>).createdAt !== 'string' ||
        typeof (parsed as Partial<AdminCursorV2>).id !== 'string' ||
        !UUID_PATTERN.test((parsed as AdminCursorV2).id)
      ) {
        throw new Error('invalid cursor shape');
      }
      const { createdAt, id } = parsed as AdminCursorV2;
      const date = new Date(createdAt);
      if (
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(createdAt) ||
        !Number.isFinite(date.getTime()) ||
        date.toISOString() !== createdAt.replace(/(\.\d{3})\d{3}Z$/, '$1Z')
      ) {
        throw new Error('invalid cursor date');
      }
      return { createdAt, id };
    } catch (error) {
      if (error instanceof OutboxCursorError) throw error;
      throw new OutboxCursorError();
    }
  }

  private mapMutationResult(row: {
    outcome: string;
    current_status: unknown;
  }): OutboxAdminMutationResult {
    switch (row.outcome) {
      case 'applied':
      case 'not_found':
      case 'lost_claim':
        return { outcome: row.outcome };
      case 'conflict':
        return {
          outcome: 'conflict',
          currentStatus: String(row.current_status) as OutboxRecord['status'],
        };
      default:
        throw new Error(
          `Unknown outbox admin mutation outcome: ${row.outcome}`,
        );
    }
  }

  private normalizeLimit(limit: number | undefined): number {
    if (limit === undefined) return DEFAULT_ADMIN_LIMIT;
    // Prisma binds NaN as NULL, which makes PostgreSQL LIMIT unbounded.
    if (!Number.isFinite(limit)) {
      throw new OutboxConfigurationError('limit', 'must be a finite number');
    }
    return Math.min(Math.max(Math.trunc(limit), 1), MAX_ADMIN_LIMIT);
  }

  private toNullableNumber(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    return this.toNumber(value);
  }

  private toNumber(value: unknown): number {
    if (value === null || value === undefined) return 0;
    return Number(value);
  }
}

/**
 * Privileged global outbox control-plane access. The package does not perform
 * caller authentication or RBAC for this service.
 */
@Injectable()
export class OutboxOperatorService extends OutboxAdminBase<OutboxListOptions> {
  constructor(@Inject(OUTBOX_OPTIONS) options: OutboxOptions) {
    super(options, null);
  }
}

/**
 * @deprecated Use {@link OutboxOperatorService}. This compatibility name is a
 * privileged global control-plane API and is not tenant-safe by itself.
 */
export { OutboxOperatorService as OutboxAdminService };

// Read the optional column by name so the same statement works on an unmodified
// table. Check the live trigger on the actual relation, never a cached capability.
const FAILURE_TOKEN = "(pg_catalog.to_jsonb(o)->>'failure_token')";
const FAILURE_TRACKING = `
  current_setting('session_replication_role') <> 'replica'
  AND EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
    WHERE t.tgrelid = o.tableoid AND t.tgname = 'nestarc_outbox_failure_token_v1'
      AND t.tgenabled IN ('O', 'A')
  )`;

async function retryRows(
  tx: OutboxRetryTransaction,
  sql: string,
  values: unknown[],
) {
  // Prisma interactive clients can expose nested transactions. Check the
  // root-only connection method instead. Plain query wrappers are host-owned.
  if (
    tx &&
    typeof tx === 'object' &&
    !('$connect' in tx && typeof tx.$connect === 'function') &&
    !('totalCount' in tx)
  ) {
    if ('$queryRawUnsafe' in tx && typeof tx.$queryRawUnsafe === 'function') {
      return tx.$queryRawUnsafe<Record<string, unknown>[]>(sql, ...values);
    }
    if ('query' in tx && typeof tx.query === 'function') {
      return (await tx.query(sql, values)).rows;
    }
  }
  throw new OutboxConfigurationError(
    'tx',
    'requires a transaction-bound query client',
  );
}

function requireUuid(value: string, field: string): void {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new OutboxConfigurationError(field, 'must be a UUID');
  }
}

class OutboxTenantAdminScope extends OutboxAdminBase<OutboxTenantListOptions> {
  constructor(
    options: OutboxOptions,
    private readonly tenantId: string,
  ) {
    super(options, tenantId);
  }

  /** Returns null if this failure cannot be conditionally retried. */
  async getFailure(
    tx: OutboxRetryTransaction,
    eventId: string,
  ): Promise<OutboxFailure | null> {
    requireUuid(eventId, 'eventId');
    const [row] = await retryRows(
      tx,
      `
      SELECT ${RECORD_SELECT}, ${FAILURE_TOKEN} AS failure_token
      FROM outbox_events AS o
      WHERE o.tenant_id = $1 AND o.id = $2::uuid AND o.status = 'FAILED'
        AND ${FAILURE_TRACKING}
    `,
      [this.tenantId, eventId],
    );
    const token = row?.failure_token;
    if (typeof token !== 'string' || !UUID_PATTERN.test(token)) return null;
    const record = parsePersistedOutboxRecord(row);
    if (
      record.tenantId !== this.tenantId ||
      record.id !== eventId.toLowerCase() ||
      record.status !== 'FAILED'
    ) {
      return null;
    }
    return {
      ...record,
      tenantId: this.tenantId,
      status: 'FAILED',
      failureToken: token,
    };
  }

  /** Queue only the reviewed failure. Commit the receipt in the same transaction. */
  async retryIfUnchanged(
    tx: OutboxRetryTransaction,
    eventId: string,
    failureToken: string,
  ): Promise<OutboxConditionalRetryResult> {
    requireUuid(eventId, 'eventId');
    requireUuid(failureToken, 'failureToken');
    const rows = await retryRows(
      tx,
      `
      UPDATE outbox_events AS o
      SET status = 'PENDING', claim_token = NULL, lease_expires_at = NULL,
          last_error = NULL, processed_at = NULL, next_attempt_at = NOW(), updated_at = NOW()
      WHERE o.tenant_id = $1 AND o.id = $2::uuid AND o.status = 'FAILED'
        AND ${FAILURE_TOKEN} = $3::uuid::text AND ${FAILURE_TRACKING}
      RETURNING o.id
    `,
      [this.tenantId, eventId, failureToken],
    );
    return { outcome: rows.length === 1 ? 'applied' : 'conflict' };
  }
}

/**
 * Creates an outbox admin API whose every query is fenced by one expected
 * tenant id. The caller remains responsible for authorizing that identity.
 */
@Injectable()
export class OutboxTenantAdminService {
  constructor(
    @Inject(OUTBOX_OPTIONS) private readonly options: OutboxOptions,
  ) {}

  forTenant(expectedTenantId: string): OutboxTenantAdminScope {
    if (
      typeof expectedTenantId !== 'string' ||
      expectedTenantId.length === 0 ||
      expectedTenantId.trim() !== expectedTenantId
    ) {
      throw new Error(
        'Outbox tenant admin scope requires a non-empty canonical tenant id',
      );
    }

    return new OutboxTenantAdminScope(this.options, expectedTenantId);
  }
}
