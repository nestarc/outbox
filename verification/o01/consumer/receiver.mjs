import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { prisma } from './client.mjs';
import {
  InboxConflictError,
  InboxPermanentError,
  InboxService,
} from '@nestarc/inbox';

const route = { consumer: 'shipping', eventType: 'ship', schemaVersion: 1 };

function envelope(messageId, fingerprint) {
  return {
    ...route,
    scope: { kind: 'tenant', id: 'T' },
    source: 'orders',
    messageId,
    payload: { actionId: 'order-1', fingerprint },
  };
}

export async function createInbox(observer, config) {
  const migration = import.meta
    .resolve('@nestarc/inbox/sql/create-inbox-table.sql');
  await observer.query(await readFile(new URL(migration), 'utf8'));
  // Neither table cascades on Inbox deletion. Only the host receipt can
  // prevent a second effect once the delivery identity has been forgotten.
  await observer.query(`
    CREATE TABLE shipments (
      seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      inbox_id uuid NOT NULL, fingerprint text NOT NULL, result text NOT NULL
    );
    CREATE TABLE ship_receipts (
      tenant_id text NOT NULL, action_id text NOT NULL, effect_type text NOT NULL,
      fingerprint text, result text,
      CHECK ((fingerprint IS NULL) = (result IS NULL)),
      PRIMARY KEY (tenant_id, action_id, effect_type)
    )`);
  const client = prisma(config);
  let mode, pending, decision;
  const inbox = new InboxService({
    prisma: client,
    worker: { enabled: false, concurrency: 1 },
    handlers: [{ ...route, handle }],
  });

  async function reset(nextMode) {
    assert.ok(!pending);
    assert.ok(['full', 'key', 'none'].includes(nextMode));
    mode = nextMode;
    await observer.query(
      'TRUNCATE public.nestarc_inbox, shipments, ship_receipts',
    );
  }

  async function handle({ actionId, fingerprint }, { tx, inboxId, scope }) {
    const key = [scope.id, actionId, route.eventType];
    const result = pending ? 'result-A' : 'result-R';
    if (mode !== 'none') {
      const inserted = await tx.$executeRawUnsafe(
        `INSERT INTO ship_receipts VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
        ...key,
        mode === 'full' ? fingerprint : null,
        mode === 'full' ? result : null,
      );
      if (!inserted) {
        const [first] = await tx.$queryRawUnsafe(
          `SELECT fingerprint, result FROM ship_receipts
            WHERE tenant_id=$1 AND action_id=$2 AND effect_type=$3`,
          ...key,
        );
        if (first.fingerprint === fingerprint) {
          assert.equal(first.result, 'result-A');
          decision = 'recovered';
          return;
        }
        decision = first.fingerprint === null ? 'manual' : 'conflict';
        throw new InboxPermanentError(decision);
      }
    }
    assert.equal(
      await tx.$executeRawUnsafe(
        'INSERT INTO shipments (inbox_id,fingerprint,result) VALUES ($1::uuid,$2,$3)',
        inboxId,
        fingerprint,
        result,
      ),
      1,
    );
    if (pending) {
      // Stop inside the actual interactive transaction, before completion.
      pending.started.resolve('processing');
      await pending.release.promise;
    }
    decision = 'committed';
  }

  async function checkCommit(id) {
    const { rows } = await observer.query(
      `SELECT i.xmin::text AS completion, s.xmin::text AS effect,
              r.xmin::text AS receipt
         FROM public.nestarc_inbox i JOIN shipments s ON s.inbox_id=i.id
         LEFT JOIN ship_receipts r ON r.tenant_id=i.scope_id
          AND r.action_id=i.payload->>'actionId' AND r.effect_type=i.event_type
        WHERE i.id=$1 AND i.status='COMPLETED'`,
      [id],
    );
    assert.equal(rows.length, 1);
    const { completion, effect, receipt } = rows[0];
    assert.equal(effect, completion);
    assert.equal(receipt, mode === 'none' ? null : completion);
  }

  async function open(messageId, fingerprint) {
    assert.ok(!pending);
    const { id, kind } = await inbox.accept(envelope(messageId, fingerprint));
    assert.equal(kind, 'accepted');
    const started = Promise.withResolvers();
    pending = { id, started, release: Promise.withResolvers() };
    pending.done = inbox.runOnce();
    return Promise.race([
      started.promise,
      pending.done.then(() => assert.fail('Inbox ended before the barrier')),
    ]);
  }

  async function finish() {
    const { release, done, id } = pending;
    release.resolve();
    assert.equal(await done, 1);
    pending = null;
    await checkCommit(id);
    return 'committed';
  }

  async function receive(messageId, fingerprint) {
    let receipt;
    try {
      receipt = await inbox.accept(envelope(messageId, fingerprint));
    } catch (error) {
      if (error instanceof InboxConflictError) return 'conflict';
      throw error;
    }
    if (receipt.kind === 'duplicate') {
      assert.equal(await inbox.runOnce(), 0);
      return 'duplicate';
    }
    assert.ok(!pending);
    assert.equal(receipt.kind, 'accepted');
    decision = null;
    assert.equal(await inbox.runOnce(), 1);
    assert.ok(decision, 'Inbox handler did not decide');
    const row = await inbox.admin.forTenant('T').get(receipt.id);
    if (decision === 'manual' || decision === 'conflict') {
      assert.equal(row.status, 'DEAD');
      assert.equal(row.lastErrorCode, 'PERMANENT_ERROR');
    } else {
      assert.equal(row.status, 'COMPLETED');
      if (decision === 'committed') await checkCommit(receipt.id);
    }
    return decision;
  }

  async function clean(op) {
    // Match the Date precision used by the public purge API. A strict
    // boundary must retain the row, one millisecond later it is eligible.
    const delta = {
      before: -1,
      boundary: 0,
      purgeBoundary: 0,
      purge: 1,
      delete: 1,
    }[op];
    assert.ok(Number.isInteger(delta));
    const {
      rows: [row],
    } = await observer.query(`
      UPDATE public.nestarc_inbox
         SET completed_at=date_trunc('milliseconds',completed_at)
       WHERE scope_kind='tenant' AND scope_id='T' AND status='COMPLETED'
       RETURNING completed_at, fingerprint`);
    const before = new Date(
      (row?.completed_at.getTime() ?? Date.now()) + delta,
    );
    if (op === 'purge' || op === 'purgeBoundary') {
      const count = await inbox.admin
        .forTenant('T')
        .purgeCompletedPayload({ before, limit: 1 });
      if (count) {
        const { rows } = await observer.query(`
          SELECT fingerprint FROM public.nestarc_inbox WHERE payload IS NULL AND payload_purged`);
        assert.deepEqual(rows, [{ fingerprint: row.fingerprint }]);
      }
      return count;
    }
    // Experimental host retention policy. Inbox itself only purges payloads.
    const removed = await observer.query(
      `DELETE FROM public.nestarc_inbox
        WHERE scope_kind='tenant' AND scope_id='T' AND status='COMPLETED'
          AND completed_at < $1::timestamptz`,
      [before],
    );
    return removed.rowCount;
  }

  async function read() {
    // A completion lookup can only see a shipment via its surviving
    // completed Inbox record. A full host receipt remains readable separately.
    const {
      rows: [receipt],
    } = await observer.query(
      mode === 'full'
        ? `SELECT fingerprint,result FROM ship_receipts
            WHERE tenant_id='T' AND action_id='order-1' AND effect_type='ship'`
        : `SELECT s.fingerprint,s.result FROM shipments s
             JOIN public.nestarc_inbox i ON i.id=s.inbox_id
            WHERE i.status='COMPLETED' AND i.scope_kind='tenant' AND i.scope_id='T'`,
    );
    return receipt ? { outcome: 'found', receipt } : { outcome: 'unknown' };
  }

  async function snapshot() {
    const [records, keys, effects] = await observer.query(`
      SELECT status,payload_purged FROM public.nestarc_inbox;
      SELECT fingerprint,result FROM ship_receipts;
      SELECT fingerprint,result FROM shipments ORDER BY seq`);
    assert.ok(records.rowCount <= 1 && keys.rowCount <= 1);
    const [record] = records.rows;
    const [key] = keys.rows;
    return {
      inbox: record?.status ?? null,
      purged: record?.payload_purged ?? false,
      key: key?.fingerprint === null ? 'key' : (key ?? null),
      effects: effects.rows,
    };
  }

  async function close() {
    try {
      pending?.release.resolve();
      await inbox.close();
    } finally {
      await client.$disconnect();
    }
  }

  return { reset, open, finish, receive, clean, read, snapshot, close };
}
