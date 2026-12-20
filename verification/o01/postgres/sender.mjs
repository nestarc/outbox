import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { crashSession, trackQuery, waitForBlock } from './fixture.mjs';

const require = createRequire(import.meta.url);
require('ts-node/register/transpile-only');
const {
  OutboxTenantAdminService,
} = require('../../../src/outbox.admin.service.ts');

function admin(tx) {
  // The unconditional API takes a Prisma-like query method. Bind that
  // method to the same checked-out pg connection as the host transaction.
  const prisma = {
    async $queryRawUnsafe(sql, ...args) {
      return (await tx.query(sql, args)).rows;
    },
  };
  return new OutboxTenantAdminService({ prisma }).forTenant('T');
}

const receiptFields = `id, tenant_id AS "tenantId", event_id AS "eventId",
  approved_token AS "approvedToken", failure_token AS "failureToken"`;

export async function createSender({ observer, worker, ...operators }, driver) {
  const scripts = await Promise.all(
    ['create-outbox-table', 'enable-failure-tokens'].map((name) =>
      readFile(
        new URL('../../../src/sql/' + name + '.sql', import.meta.url),
        'utf8',
      ),
    ),
  );
  for (const sql of scripts) await observer.query(sql);
  await observer.query(`
    CREATE TABLE authority (issuance int NOT NULL, active boolean NOT NULL);
    CREATE TABLE deliveries (name text PRIMARY KEY, claim uuid UNIQUE NOT NULL, outcome text NOT NULL);
    CREATE TABLE reviews (
      id text PRIMARY KEY, tenant_id text NOT NULL, event_id uuid NOT NULL,
      failure_token uuid NOT NULL, issuance int NOT NULL,
      consumed boolean NOT NULL DEFAULT false, revoked boolean NOT NULL DEFAULT false
    );
    CREATE TABLE receipts (
      seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      id text UNIQUE NOT NULL REFERENCES reviews, tenant_id text NOT NULL, event_id uuid NOT NULL,
      approved_token uuid NOT NULL, failure_token uuid NOT NULL
    )`);

  let eventId, policy, keyAvailable, reads;
  const tokens = new Map();
  let prepared = null;
  const pending = new Map();

  async function reset(name, available) {
    assert.equal(prepared, null);
    assert.equal(pending.size, 0);
    policy = name;
    keyAvailable = available;
    reads = {};
    tokens.clear();
    const setup = `
      TRUNCATE outbox_events, deliveries, authority, reviews, receipts;
      INSERT INTO authority VALUES (1, true);`;
    if (driver) {
      await observer.query(setup);
      eventId = await driver.seed();
      return;
    }
    const results = await observer.query(`${setup}
      INSERT INTO outbox_events (tenant_id, event_type, payload, max_retries)
        VALUES ('T', 'ship', '{"actionId":"order-1","fingerprint":"h1"}', 2) RETURNING id`);
    eventId = results.at(-1).rows[0].id;
  }

  // UUIDs are only renamed for comparison, never in the predicates.
  function normalize(record) {
    assert.equal(record.eventId, eventId);
    const data = { ...record, eventId: 'E' };
    for (const field of ['approvedToken', 'failureToken']) {
      if (data[field] != null) {
        assert.ok(tokens.has(data[field]), 'Unobserved failure token');
        data[field] = tokens.get(data[field]);
      }
    }
    return data;
  }

  // O01-2 drives the worker in SQL. O01-4 supplies a package-backed driver.
  async function dispatch(name) {
    if (driver) return driver.dispatch(name, eventId);
    const { rows } = await worker.query(
      `
      WITH claimed AS (
        UPDATE outbox_events SET status='PROCESSING', claim_token=gen_random_uuid(),
          lease_expires_at=now()+interval '1 hour'
        WHERE id=$1 AND status='PENDING' AND (next_attempt_at IS NULL OR next_attempt_at <= now())
        RETURNING claim_token, payload
      )
      INSERT INTO deliveries SELECT $2, claim_token, 'unknown' FROM claimed
      RETURNING (SELECT payload->>'fingerprint' FROM claimed) AS fingerprint`,
      [eventId, name],
    );
    return rows[0];
  }

  async function workerControl(op) {
    await driver[op](eventId);
  }

  async function reportInSql(name, outcome) {
    const success = ['committed', 'recovered'].includes(outcome);
    const {
      rows: [row],
    } = await worker.query(
      `
      WITH observed AS (
        UPDATE deliveries SET outcome=$2 WHERE name=$1 RETURNING claim
      )
      UPDATE outbox_events SET
        status=CASE WHEN $3 THEN 'SENT' WHEN retry_count+1 >= max_retries THEN 'FAILED' ELSE 'PENDING' END,
        retry_count=retry_count + CASE WHEN $3 THEN 0 ELSE 1 END,
        claim_token=NULL, lease_expires_at=NULL,
        next_attempt_at=CASE WHEN NOT $3 AND retry_count+1 < max_retries THEN now() END
      FROM observed WHERE id=$4 AND status='PROCESSING' AND claim_token=observed.claim
        AND lease_expires_at > now()
      RETURNING status, failure_token`,
      [name, outcome, success, eventId],
    );
    return row;
  }

  async function report(name, outcome) {
    const row = driver
      ? await driver.report(name, outcome, eventId)
      : await reportInSql(name, outcome);
    assert.ok(row, 'Unmatched claim');
    if (row.status === 'FAILED') {
      assert.ok(row.failure_token && !tokens.has(row.failure_token));
      tokens.set(row.failure_token, 'F' + (tokens.size + 1));
    }
    return {
      outcome: row.status,
      failureToken: row.failure_token && tokens.get(row.failure_token),
    };
  }

  async function approve(id) {
    await worker.query('BEGIN');
    const failure = await admin(worker).getFailure(worker, eventId);
    assert.ok(failure);
    const result = await worker.query(
      `
      INSERT INTO reviews (id,tenant_id,event_id,failure_token,issuance)
      SELECT $1,$2,$3,$4,issuance FROM authority WHERE active`,
      [id, failure.tenantId, failure.id, failure.failureToken],
    );
    await worker.query('COMMIT');
    return result.rowCount
      ? { outcome: 'approved', failureToken: tokens.get(failure.failureToken) }
      : { outcome: 'denied' };
  }

  async function execute(tx, id) {
    await tx.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const {
      rows: [review],
    } = await tx.query(
      `
      SELECT r.*, a.active, a.issuance = r.issuance AS valid
      FROM reviews r CROSS JOIN authority a
      WHERE r.id=$1 AND r.tenant_id='T' AND r.event_id=$2
      FOR UPDATE OF r FOR SHARE OF a`,
      [id, eventId],
    );
    if (!review?.active) return { outcome: 'denied' };
    if (review.consumed) {
      const {
        rows: [receipt],
      } = await tx.query(
        'SELECT ' + receiptFields + ' FROM receipts WHERE id=$1',
        [id],
      );
      return { outcome: 'replayed', receipt: normalize(receipt) };
    }
    if (!review.valid || review.revoked) return { outcome: 'denied' };

    // Capture the actual token under the outbox row lock, including for A.
    // A competing operator resumes this same statement after commit/rollback.
    const {
      rows: [current],
    } = await tx.query(
      "SELECT failure_token, payload FROM outbox_events WHERE id=$1 AND tenant_id='T' AND status='FAILED' FOR UPDATE",
      [eventId],
    );
    if (!current) return { outcome: 'stale' };
    if (policy === 'C' || policy === 'D') {
      const { receipt } = reads[id];
      // Branches that do not reach the conditional UPDATE must still
      // reject a stale review before returning a result or a manual hold.
      if (
        (receipt || (policy === 'D' && !keyAvailable)) &&
        current.failure_token !== review.failure_token
      )
        return { outcome: 'stale' };
      if (receipt) {
        return receipt.fingerprint === current.payload.fingerprint
          ? { outcome: 'recovered', result: receipt.result }
          : { outcome: 'conflict' };
      }
      if (policy === 'D' && !keyAvailable) {
        const unknown = await tx.query(
          "SELECT 1 FROM deliveries WHERE outcome <> 'rolledBack'",
        );
        if (unknown.rowCount) return { outcome: 'manual' };
      }
    }
    const scope = admin(tx);
    const reply =
      policy === 'A'
        ? await scope.retry(eventId)
        : await scope.retryIfUnchanged(tx, eventId, review.failure_token);
    if (reply.outcome === 'conflict') return { outcome: 'stale' };
    assert.equal(reply.outcome, 'applied');
    const saved = await tx.query(
      `
      WITH consumed AS (
        UPDATE reviews SET consumed=true WHERE id=$1 AND NOT consumed RETURNING *
      )
      INSERT INTO receipts (id, tenant_id, event_id, approved_token, failure_token)
        SELECT id, tenant_id, event_id, failure_token, $2 FROM consumed`,
      [id, current.failure_token],
    );
    assert.equal(saved.rowCount, 1);
    // This transaction sees all three changes. The observer should still
    // see the old failure until a later explicit commit command.
    const staged = await tx.query(
      `
      SELECT 1 FROM receipts s JOIN reviews r USING (id)
        JOIN outbox_events e ON e.id=s.event_id
      WHERE s.id=$1 AND r.consumed AND e.status='PENDING' AND e.failure_token IS NULL`,
      [id],
    );
    assert.equal(staged.rowCount, 1);
    return reply;
  }

  async function apply(id) {
    const tx = operators[id];
    if (!pending.has(id)) {
      const query = trackQuery(execute(tx, id));
      pending.set(id, query);
      if (
        prepared &&
        (await waitForBlock(observer, tx, operators[prepared], query))
      ) {
        return { outcome: 'waiting' };
      }
    }
    const { result, error } = await pending.get(id);
    pending.delete(id);
    if (error) throw error;
    if (result.outcome === 'applied') prepared = id;
    else await tx.query('ROLLBACK');
    return result;
  }

  async function resolve(id, op) {
    if (prepared !== id) return { outcome: 'skipped' };
    if (op !== 'crashBefore') {
      const sql = op === 'rollback' ? 'ROLLBACK' : 'COMMIT';
      assert.equal((await operators[id].query(sql)).command, sql);
    }
    const crash = op === 'crashBefore' || op === 'crashAfter';
    if (crash) operators[id] = await crashSession(observer, id, operators[id]);
    prepared = null;
    if (op === 'rollback') return { outcome: 'rolledBack' };
    if (crash || op === 'loseReply') return { outcome: 'unknown' };
    const {
      rows: [receipt],
    } = await observer.query(
      'SELECT ' + receiptFields + ' FROM receipts WHERE id=$1',
      [id],
    );
    return { outcome: 'queued', receipt: normalize(receipt) };
  }

  async function control(id, op, read) {
    switch (op) {
      case 'approve':
        return approve(id);
      case 'read':
      case 'miss':
        reads[id] = read;
        return read;
      case 'apply':
        return apply(id);
      case 'commit':
      case 'rollback':
      case 'loseReply':
      case 'crashBefore':
      case 'crashAfter':
        return resolve(id, op);
      case 'revoke':
        if (id === 'grant')
          await worker.query('UPDATE authority SET active=false');
        else
          await worker.query('UPDATE reviews SET revoked=true WHERE id=$1', [
            id,
          ]);
        return { outcome: 'revoked' };
      case 'issue':
        await worker.query(
          'UPDATE authority SET active=true, issuance=issuance+1',
        );
        return { outcome: 'issued' };
      case 'confirmRollback':
        assert.equal(read.outcome, 'rolledBack');
        await worker.query(
          "UPDATE deliveries SET outcome='rolledBack' WHERE name=$1",
          [id],
        );
        return { outcome: 'confirmed' };
      default:
        throw new Error('Unexpected sender operation ' + op);
    }
  }

  async function snapshot() {
    const [events, grants, approvals, deliveries, receipts] =
      await observer.query(`
      SELECT tenant_id AS "tenantId", id AS "eventId", status, retry_count AS "retryCount",
        failure_token AS "failureToken", (SELECT name FROM deliveries WHERE claim=claim_token) AS active,
        CASE WHEN lease_expires_at IS NULL THEN NULL
             WHEN lease_expires_at > now() THEN 'live' ELSE 'expired' END AS lease
        FROM outbox_events;
      SELECT issuance, active FROM authority;
      SELECT id, tenant_id AS "tenantId", event_id AS "eventId", failure_token AS "failureToken",
        issuance AS grant, consumed, revoked FROM reviews;
      SELECT name, outcome FROM deliveries;
      SELECT ${receiptFields} FROM receipts ORDER BY seq`);
    assert.equal(events.rowCount, 1);
    const { active, lease, ...row } = events.rows[0];
    const authority = grants.rows[0];
    return {
      row: normalize(row),
      active,
      ...(driver?.kill ? { lease } : {}),
      issued: tokens.size,
      grant: authority.active ? authority.issuance : null,
      issuedGrants: authority.issuance,
      keyAvailable,
      prepared,
      approvals: Object.fromEntries(
        approvals.rows.map(({ id, ...r }) => [id, normalize(r)]),
      ),
      reads: structuredClone(reads),
      observed: Object.fromEntries(
        deliveries.rows.map((d) => [d.name, d.outcome]),
      ),
      commits: receipts.rows.map(normalize),
    };
  }

  return { reset, dispatch, report, control, workerControl, snapshot };
}
