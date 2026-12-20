import assert from 'node:assert/strict';
import { crashSession, trackQuery, waitForBlock } from './fixture.mjs';

const fields = `tenant_id AS "tenantId", action_id AS "actionId",
                effect_type AS "effectType", attempt, fingerprint, result`;
const lookup = `SELECT ${fields} FROM o01_effects
                 WHERE tenant_id = 'T' AND action_id = 'order-1' AND effect_type = 'ship'
                 ORDER BY id LIMIT 1`;

export async function createReceiver({ observer, workers, reader }) {
  // The business change is an append to this ledger. The same row stores
  // its receipt, so neither can survive a rollback without the other.
  await observer.query(`
    CREATE TABLE o01_effects (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      tenant_id text NOT NULL, action_id text NOT NULL, effect_type text NOT NULL,
      attempt text NOT NULL, fingerprint text NOT NULL, result text NOT NULL
    )`);
  let unique = false;
  let pinned = false;
  let owner = null;
  let attempts = {};
  const pending = new Map();

  async function close() {
    // Roll back owners and waiters concurrently, including on test failure.
    const jobs = [...pending.keys()].map((name) =>
      workers[name].query('ROLLBACK'),
    );
    if (pinned) jobs.push(reader.query('ROLLBACK'));
    await Promise.all(jobs);
    pending.clear();
    pinned = false;
    owner = null;
    attempts = {};
  }

  async function reset(enforceKey) {
    await close();
    await observer.query('TRUNCATE o01_effects');
    if (unique !== enforceKey) {
      await observer.query(
        enforceKey
          ? `ALTER TABLE o01_effects ADD CONSTRAINT o01_business_key
               UNIQUE (tenant_id, action_id, effect_type)`
          : 'ALTER TABLE o01_effects DROP CONSTRAINT o01_business_key',
      );
      unique = enforceKey;
    }
    // BEGIN alone would not pin a snapshot. Take the first read before A.
    await reader.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    pinned = true;
    assert.equal((await reader.query(lookup)).rowCount, 0);
  }

  async function send(name, fingerprint) {
    assert.ok(!attempts[name], 'Attempt IDs are single use');
    const client = workers[name];
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const query = trackQuery(
      client.query(
        `INSERT INTO o01_effects
           (tenant_id, action_id, effect_type, attempt, fingerprint, result)
         VALUES ('T', 'order-1', 'ship', $1, $2, $3)
         ON CONFLICT DO NOTHING RETURNING ${fields}`,
        [name, fingerprint, 'result-' + name],
      ),
    );
    pending.set(name, query);
    if (
      owner &&
      (await waitForBlock(observer, client, workers[owner], query))
    ) {
      attempts[name] = { state: 'waiting', fingerprint };
    } else {
      const { result, error } = await query;
      if (error) throw error;
      if (unique && result.rowCount) owner = name;
      attempts[name] = { state: 'open', fingerprint };
    }
    return { outcome: attempts[name].state };
  }

  async function finish(name, op) {
    const tx = attempts[name];
    if (!tx) return { outcome: 'skipped' };
    const client = workers[name];
    const query = pending.get(name);
    assert.ok(query, 'Closed attempt');
    if (op === 'rollback' || op === 'crashBefore') {
      if (op === 'crashBefore') {
        assert.equal(tx.state, 'open');
        workers[name] = await crashSession(observer, name, client);
      } else {
        if (tx.state === 'waiting' && owner) {
          const { rows } = await observer.query(
            'SELECT pg_cancel_backend($1) AS ok',
            [client.processID],
          );
          assert.equal(rows[0].ok, true);
          assert.equal((await query).error?.code, '57014');
        }
        await client.query('ROLLBACK');
      }
      pending.delete(name);
      if (owner === name) owner = null;
      tx.state = 'rolledBack';
      return { outcome: op === 'crashBefore' ? 'unknown' : tx.state };
    }
    assert.ok(['commit', 'crashAfter', 'loseReply'].includes(op));
    if (
      owner &&
      owner !== name &&
      (await waitForBlock(observer, client, workers[owner], query))
    ) {
      return { outcome: 'waiting' };
    }
    const { result, error } = await query;
    if (error) throw error;
    let reply;
    if (result.rowCount) {
      reply = { outcome: 'committed', result: result.rows[0].result };
    } else {
      // ON CONFLICT may have waited for a winner invisible to the INSERT
      // snapshot. A new READ COMMITTED statement can now see its result.
      const {
        rows: [first],
      } = await client.query(lookup);
      assert.ok(first, 'Conflicting receipt missing');
      reply =
        first.fingerprint === tx.fingerprint
          ? { outcome: 'recovered', result: first.result }
          : { outcome: 'conflict' };
    }
    assert.equal((await client.query('COMMIT')).command, 'COMMIT');
    if (op === 'crashAfter')
      workers[name] = await crashSession(observer, name, client);
    pending.delete(name);
    if (owner === name) owner = null;
    tx.state = reply.outcome;
    tx.result = reply.result;
    return op === 'commit' ? reply : { outcome: 'unknown' };
  }

  async function read(lagging) {
    const {
      rows: [receipt],
    } = await (lagging ? reader : observer).query(lookup);
    return receipt ? { outcome: 'found', receipt } : { outcome: 'unknown' };
  }

  async function snapshot() {
    // A waiter is reported as waiting until its statement is collected by
    // finish. Committed effects always come from an independent connection.
    const { rows: commits } = await observer.query(
      `SELECT ${fields} FROM o01_effects ORDER BY id`,
    );
    return { unique, owner, attempts: structuredClone(attempts), commits };
  }

  return { reset, send, finish, read, snapshot, close };
}
