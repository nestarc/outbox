import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('ts-node/register/transpile-only');
const { OutboxEmitter } = require('../../../src/outbox.emitter.ts');
const { OutboxEvent } = require('../../../src/outbox.event.ts');
const { OutboxPoller } = require('../../../src/outbox.poller.ts');

class Ship extends OutboxEvent {
  static eventType = 'ship';
  actionId = 'order-1';
  fingerprint = 'h1';
}

// Keep the package's tagged SQL intact, binding parameters on one pg.Client.
function rawClient(db) {
  function query(parts, values) {
    const sql = parts.reduce((text, part, i) => text + '$' + i + part);
    return db.query(sql, values);
  }
  return {
    async $queryRaw(parts, ...values) {
      return (await query(parts, values)).rows;
    },
    async $executeRaw(parts, ...values) {
      return (await query(parts, values)).rowCount;
    },
  };
}

export function createWorker(db) {
  const prisma = rawClient(db);
  const options = {
    prisma,
    delivery: { mode: 'publisher' },
    polling: { enabled: false, batchSize: 1 },
    retry: { maxRetries: 2, backoff: 'fixed', initialDelay: 0 },
  };
  const emitter = new OutboxEmitter(options);
  const calls = { emitted: 0, published: 0, reported: 0 };
  let active = null;
  const poller = new OutboxPoller(options, {
    async publish(record) {
      calls.published++;
      active.started.resolve(record);
      const outcome = await active.reply.promise;
      if (outcome !== 'committed' && outcome !== 'recovered') {
        throw new Error(outcome);
      }
    },
  });

  async function seed() {
    assert.equal(active, null);
    await db.query('BEGIN');
    try {
      await emitter.emit(prisma, new Ship(), { tenantId: 'T' });
      const { rows } = await db.query('SELECT id FROM outbox_events');
      assert.equal(rows.length, 1);
      assert.equal((await db.query('COMMIT')).command, 'COMMIT');
      calls.emitted++;
      return rows[0].id;
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    }
  }

  async function dispatch(name, eventId) {
    // A timeout ends the sender claim even while its receiver is open.
    assert.equal(active, null, 'Overlapping sender polls');
    const started = Promise.withResolvers();
    const reply = Promise.withResolvers();
    active = { name, eventId, started, reply };
    active.done = poller.poll();
    const record = await Promise.race([started.promise, active.done]);
    if (!record) {
      active = null; // The poll completed without an eligible row.
      return;
    }
    assert.equal(record.id, eventId);
    assert.equal(record.tenantId, 'T');
    assert.equal(record.eventType, 'ship');
    assert.equal(record.maxRetries, 2);
    assert.equal(record.payload.actionId, 'order-1');
    // The publisher intentionally receives no private claim token.
    const { rows } = await db.query(
      `INSERT INTO deliveries (name, claim, outcome)
       SELECT $1, claim_token, 'unknown' FROM outbox_events
       WHERE id=$2 AND status='PROCESSING' AND lease_expires_at > now()
       RETURNING claim`,
      [name, eventId],
    );
    assert.equal(rows.length, 1);
    active.claim = rows[0].claim;
    return { fingerprint: record.payload.fingerprint };
  }

  async function report(name, outcome, eventId) {
    assert.equal(active?.name, name);
    assert.equal(active.eventId, eventId);
    assert.ok(
      ['unknown', 'rolledBack', 'conflict', 'committed', 'recovered'].includes(
        outcome,
      ),
    );
    active.reply.resolve(outcome);
    await active.done; // Wait for the poller's fenced status transition.
    const { claim } = active;
    active = null;
    const { rows } = await db.query(
      `UPDATE deliveries d SET outcome=$3 FROM outbox_events e
       WHERE d.name=$1 AND d.claim=$2 AND d.outcome='unknown' AND e.id=$4
         AND e.status <> 'PROCESSING' AND e.claim_token IS NULL AND e.lease_expires_at IS NULL
       RETURNING e.status, e.failure_token, e.processed_at, e.last_error`,
      [name, claim, outcome, eventId],
    );
    assert.equal(rows.length, 1, 'Missing poller transition');
    if (outcome === 'committed' || outcome === 'recovered') {
      assert.ok(rows[0].processed_at, 'Missing poller completion time');
    } else {
      assert.equal(rows[0].last_error, outcome, 'Missing publish error');
    }
    calls.reported++;
    return rows[0];
  }

  async function close() {
    active?.reply.resolve('unknown');
    await poller.stop();
    active = null;
  }

  return { seed, dispatch, report, close, calls };
}
