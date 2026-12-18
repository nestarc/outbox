import type { OutboxRecord } from './outbox-record.interface';

/** An active caller-owned PostgreSQL transaction, never a pool or root client. */
export type OutboxRetryTransaction =
  | {
      query(
        sql: string,
        values: unknown[],
      ): Promise<{ rows: Record<string, unknown>[] }>;
    }
  | {
      $queryRawUnsafe<T = unknown>(
        sql: string,
        ...values: unknown[]
      ): Promise<T>;
    };

/** A tenant failure snapshot. Bind the token to this event and the authorized tenant. */
export interface OutboxFailure extends OutboxRecord {
  readonly tenantId: string;
  readonly status: 'FAILED';
  readonly failureToken: string;
}

/** A conflict intentionally does not disclose the existence of another tenant's event. */
export type OutboxConditionalRetryResult = { outcome: 'applied' | 'conflict' };

export interface OutboxStats {
  pending: number;
  processing: number;
  sent: number;
  failed: number;
  oldestPendingAgeMs: number | null;
  oldestProcessingAgeMs: number | null;
}

export interface OutboxListOptions {
  status?: OutboxRecord['status'];
  eventType?: string;
  tenantId?: string;
  limit?: number;
  before?: Date;
  after?: Date;
}

export type OutboxTenantListOptions = Omit<OutboxListOptions, 'tenantId'>;

export interface OutboxPageOptions extends OutboxListOptions {
  /** Opaque exclusive continuation cursor returned by a previous page. */
  cursor?: string;
}

export type OutboxTenantPageOptions = Omit<OutboxPageOptions, 'tenantId'>;

export interface OutboxListPage {
  records: OutboxRecord[];
  nextCursor: string | null;
}

export interface OutboxHealthOptions {
  maxOldestPendingAgeMs?: number;
  maxFailedCount?: number;
}

export interface OutboxHealth {
  ok: boolean;
  stats: OutboxStats;
  reasons: string[];
}

export type OutboxAdminMutationResult =
  | { outcome: 'applied' }
  | { outcome: 'not_found' }
  | {
      outcome: 'conflict';
      currentStatus: OutboxRecord['status'];
    }
  | { outcome: 'lost_claim' };
