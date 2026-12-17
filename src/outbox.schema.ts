import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { OUTBOX_OPTIONS } from './outbox.constants';
import {
  MISSING_ID_PRIMARY_KEY,
  OutboxSchemaError,
} from './errors/outbox-schema.error';
import type { OutboxOptions } from './interfaces/outbox-options.interface';

export const REQUIRED_OUTBOX_SCHEMA_VERSION = '0.3.0';

const REQUIRED_COLUMNS = [
  'id',
  'event_type',
  'payload',
  'status',
  'created_at',
  'updated_at',
  'processed_at',
  'next_attempt_at',
  'retry_count',
  'max_retries',
  'last_error',
  'tenant_id',
  'aggregate_type',
  'aggregate_id',
  'partition_key',
  'idempotency_key',
  'correlation_id',
  'causation_id',
  'headers',
  'occurred_at',
  'claim_token',
  'lease_expires_at',
] as const;

const REQUIRED_INDEXES = [
  'idx_outbox_pending',
  'idx_outbox_processing',
  'idx_outbox_processing_claim_token',
  'idx_outbox_processing_lease_expiry',
  'idx_outbox_failed',
  'idx_outbox_admin_created',
  'idx_outbox_tenant_admin',
  'idx_outbox_tenant_status_admin',
  'idx_outbox_tenant_processing',
  'idx_outbox_sent_retention',
  'idx_outbox_tenant_sent_retention',
] as const;

const REQUIRED_CONSTRAINTS = [
  'chk_status',
  'chk_retry_count_nonnegative',
  'chk_max_retries_positive',
  'chk_payload_object',
  'chk_headers_object',
  'chk_nonprocessing_claim_clear',
] as const;

type SchemaInventoryRow = {
  tableExists: boolean;
  hasIdPrimaryKey: boolean;
  columns: string[];
  indexes: string[];
  constraints: string[];
};

/**
 * Fails during Nest initialization with an actionable version diagnosis before
 * poller/admin SQL can fail with a generic missing-column error.
 */
@Injectable()
export class OutboxSchemaGuard implements OnModuleInit {
  private validation: Promise<void> | null = null;

  constructor(
    @Inject(OUTBOX_OPTIONS) private readonly options: OutboxOptions,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.assertCompatible();
  }

  assertCompatible(): Promise<void> {
    this.validation ??= this.inspect();
    return this.validation;
  }

  private async inspect(): Promise<void> {
    // Resolve the same unqualified name used by runtime SQL. Its relation may
    // live after the first schema in the connection's search_path.
    const rows = await this.options.prisma.$queryRaw<SchemaInventoryRow[]>`
      WITH target AS (
        SELECT to_regclass('outbox_events') AS relid
      )
      SELECT
        target.relid IS NOT NULL AS "tableExists",
        EXISTS (
          SELECT 1
          FROM pg_index i
          JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
          WHERE i.indrelid = target.relid
            AND i.indisprimary AND i.indisvalid AND i.indnkeyatts = 1
            AND a.attname = 'id' AND a.attnotnull
        ) AS "hasIdPrimaryKey",
        ARRAY(
          SELECT attname::text
          FROM pg_attribute
          WHERE attrelid = target.relid AND attnum > 0 AND NOT attisdropped
        ) AS columns,
        ARRAY(
          SELECT c.relname::text
          FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
          WHERE i.indrelid = target.relid AND i.indisvalid
        ) AS indexes,
        ARRAY(
          SELECT conname::text
          FROM pg_constraint
          WHERE conrelid = target.relid
        ) AS constraints
      FROM target
    `;
    const inventory = rows[0];
    if (!inventory) {
      throw new OutboxSchemaError(REQUIRED_OUTBOX_SCHEMA_VERSION, 'unknown', [
        'schema inventory',
      ]);
    }

    const missing = [
      ...REQUIRED_COLUMNS.filter(
        (name) => !inventory.columns.includes(name),
      ).map((name) => `column:${name}`),
      ...REQUIRED_INDEXES.filter(
        (name) => !inventory.indexes.includes(name),
      ).map((name) => `index:${name}`),
      ...REQUIRED_CONSTRAINTS.filter(
        (name) => !inventory.constraints.includes(name),
      ).map((name) => `constraint:${name}`),
    ];
    if (!inventory.hasIdPrimaryKey) missing.push(MISSING_ID_PRIMARY_KEY);
    if (!inventory.tableExists || missing.length > 0) {
      throw new OutboxSchemaError(
        REQUIRED_OUTBOX_SCHEMA_VERSION,
        this.classifyActualVersion(inventory),
        inventory.tableExists ? missing : ['table:outbox_events'],
      );
    }
  }

  private classifyActualVersion(inventory: SchemaInventoryRow): string {
    if (!inventory.tableExists) return 'missing';
    if (!inventory.columns.includes('aggregate_type')) return '0.1.x';
    if (!inventory.columns.includes('claim_token')) return '0.2.x';
    return 'incomplete-current';
  }
}
